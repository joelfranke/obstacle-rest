#!/usr/bin/env node
/**
 * Copy the prod MongoDB into the local goliathon-results database.
 *
 * Uses mongodump/mongorestore when available; otherwise the mongodb Node
 * driver streams every collection document-for-document (no fabricated data).
 *
 * Credentials (first match wins):
 *   1. PROD_MONGODB_URI env
 *   2. --uri <uri>
 *   3. .env mongo_connection_stringprod (mongosh-style line)
 *
 * Usage:
 *   node scripts/copy-prod-db.js
 *   node scripts/copy-prod-db.js --force
 *   PROD_MONGODB_URI='mongodb+srv://...' node scripts/copy-prod-db.js --force
 *
 * Local target defaults to mongodb://127.0.0.1:27017/goliathon-results
 * Override with LOCAL_MONGODB_URI or --local <uri>
 */

'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const { MongoClient, BSON } = require('mongodb');

const ROOT = path.join(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const DUMP_ROOT = path.join(ROOT, 'dumps', 'prod');
const SYSTEM_DBS = new Set(['admin', 'local', 'config']);

function parseArgs(argv) {
  const out = {
    force: false,
    dumpOnly: false,
    restoreOnly: false,
    dumpDir: null,
    uri: null,
    local: null,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force' || a === '-y') out.force = true;
    else if (a === '--dump-only') out.dumpOnly = true;
    else if (a === '--restore-only') out.restoreOnly = true;
    else if (a === '--dump-dir') out.dumpDir = argv[++i];
    else if (a === '--uri') out.uri = argv[++i];
    else if (a === '--local') out.local = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return out;
}

function usage() {
  console.log(`Usage:
  node scripts/copy-prod-db.js [--force] [--uri <prodUri>] [--local <localUri>]
  node scripts/copy-prod-db.js --dump-only [--dump-dir <dir>]
  node scripts/copy-prod-db.js --restore-only --dump-dir <dir> [--force]

Copies prod MongoDB into local goliathon-results using mongodump/mongorestore
or the mongodb Node driver. Does not invent documents.`);
}

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function uriFromMongoshLine(line, fallbackUser, fallbackPass) {
  if (!line) return null;
  const host = (line.match(/mongodb\+srv:\/\/([^/"'\s]+)/) || [])[1]
    || (line.match(/mongodb:\/\/([^/"'\s]+)/) || [])[1];
  if (!host) return null;
  const user = (line.match(/--username\s+(\S+)/) || [])[1] || fallbackUser;
  const pass = (line.match(/--password\s+(\S+)/) || [])[1] || fallbackPass;
  if (!user || !pass) {
    throw new Error('Prod mongosh line is missing --username/--password (and no fallbacks in .env)');
  }
  const scheme = line.includes('mongodb+srv://') ? 'mongodb+srv' : 'mongodb';
  return `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}/?retryWrites=true&w=majority`;
}

function resolveProdUri(args, envFile) {
  if (process.env.PROD_MONGODB_URI) return process.env.PROD_MONGODB_URI;
  if (args.uri) return args.uri;
  const fromLine = uriFromMongoshLine(
    envFile.mongo_connection_stringprod,
    envFile.mongo_username,
    envFile.mongo_password
  );
  if (fromLine) return fromLine;
  throw new Error(
    'No prod URI. Set PROD_MONGODB_URI, pass --uri, or put mongo_connection_stringprod in .env'
  );
}

function resolveLocalUri(args) {
  return (
    args.local ||
    process.env.LOCAL_MONGODB_URI ||
    'mongodb://127.0.0.1:27017/goliathon-results'
  );
}

function which(cmd) {
  if (!/^[A-Za-z0-9._-]+$/.test(cmd)) return null;
  const r = spawnSync('bash', ['-lc', `command -v ${cmd}`], { encoding: 'utf8' });
  const p = (r.stdout || '').trim().split(/\r?\n/)[0];
  return p || null;
}

function askYes(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(String(answer).trim()));
    });
  });
}

function redactUri(uri) {
  return uri.replace(/\/\/([^:/@]+):([^@]+)@/, '//$1:***@');
}

function dbNameFromUri(uri, fallback) {
  try {
    const u = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http$1:'));
    const name = decodeURIComponent((u.pathname || '').replace(/^\//, ''));
    return name || fallback;
  } catch {
    return fallback;
  }
}

async function listAppDatabases(client) {
  const { databases } = await client.db().admin().listDatabases();
  return databases
    .map((d) => d.name)
    .filter((name) => !SYSTEM_DBS.has(name));
}

async function pickSourceDb(client, preferred) {
  const names = await listAppDatabases(client);
  if (!names.length) throw new Error('No non-system databases found on prod');
  if (preferred && names.includes(preferred)) return preferred;
  if (names.includes('goliathon-results')) return 'goliathon-results';
  if (names.length === 1) return names[0];
  console.log('Prod databases:', names.join(', '));
  throw new Error(
    `Ambiguous prod DB. Prefer one of: ${names.join(', ')}. Put the db name in the URI path.`
  );
}

async function dumpWithDriver(client, dbName, dumpDir) {
  fs.mkdirSync(dumpDir, { recursive: true });
  const db = client.db(dbName);
  const collections = await db.listCollections().toArray();
  const meta = { dbName, collections: [], dumpedAt: new Date().toISOString() };

  for (const colInfo of collections) {
    const name = colInfo.name;
    if (name.startsWith('system.')) continue;
    const col = db.collection(name);
    const outPath = path.join(dumpDir, `${name}.bson`);
    const fd = fs.openSync(outPath, 'w');
    let count = 0;
    const cursor = col.find({});
    for await (const doc of cursor) {
      const buf = BSON.serialize(doc);
      fs.writeSync(fd, buf);
      count += 1;
    }
    fs.closeSync(fd);

    let indexes = [];
    try {
      indexes = (await col.indexes()).filter((idx) => idx.name !== '_id_');
    } catch (_) {
      indexes = [];
    }
    fs.writeFileSync(
      path.join(dumpDir, `${name}.metadata.json`),
      JSON.stringify({ indexes, options: colInfo.options || {} }, null, 2)
    );
    meta.collections.push({ name, count, file: `${name}.bson` });
    console.log(`  dumped ${name}: ${count}`);
  }

  fs.writeFileSync(path.join(dumpDir, '_meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

async function restoreWithDriver(client, localDbName, dumpDir, { drop }) {
  const metaPath = path.join(dumpDir, '_meta.json');
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Missing ${metaPath}; run a dump first or pass --dump-dir`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const db = client.db(localDbName);

  if (drop) {
    await db.dropDatabase();
    console.log(`  dropped local database ${localDbName}`);
  }

  for (const entry of meta.collections) {
    const bsonPath = path.join(dumpDir, entry.file || `${entry.name}.bson`);
    if (!fs.existsSync(bsonPath)) {
      throw new Error(`Missing dump file: ${bsonPath}`);
    }
    const buf = fs.readFileSync(bsonPath);
    const docs = [];
    let offset = 0;
    while (offset < buf.length) {
      const size = buf.readInt32LE(offset);
      if (size < 5 || offset + size > buf.length) {
        throw new Error(`Corrupt BSON in ${bsonPath} at offset ${offset}`);
      }
      docs.push(BSON.deserialize(buf.subarray(offset, offset + size)));
      offset += size;
    }

    const col = db.collection(entry.name);
    if (docs.length) {
      // insert in chunks to avoid huge payloads
      const chunk = 500;
      for (let i = 0; i < docs.length; i += chunk) {
        await col.insertMany(docs.slice(i, i + chunk), { ordered: false });
      }
    }

    const metaFile = path.join(dumpDir, `${entry.name}.metadata.json`);
    if (fs.existsSync(metaFile)) {
      const { indexes } = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      for (const idx of indexes || []) {
        const keys = idx.key;
        const opts = { ...idx };
        delete opts.key;
        delete opts.v;
        delete opts.ns;
        try {
          await col.createIndex(keys, opts);
        } catch (err) {
          console.warn(`  index warn ${entry.name}.${idx.name || ''}: ${err.message}`);
        }
      }
    }

    const n = await col.countDocuments();
    console.log(`  restored ${entry.name}: ${n}`);
  }
}

function dumpWithCli(prodUri, dbName, dumpDir) {
  fs.mkdirSync(dumpDir, { recursive: true });
  const r = spawnSync(
    'mongodump',
    [`--uri=${prodUri}`, `--db=${dbName}`, `--out=${dumpDir}`],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) {
    throw new Error(`mongodump failed:\n${r.stderr || r.stdout}`);
  }
  console.log(r.stderr || r.stdout || 'mongodump ok');
  return path.join(dumpDir, dbName);
}

function restoreWithCli(localUri, dumpDbDir, localDbName) {
  const r = spawnSync(
    'mongorestore',
    [
      `--uri=${localUri}`,
      `--nsFrom=${path.basename(dumpDbDir)}.*`,
      `--nsTo=${localDbName}.*`,
      '--drop',
      dumpDbDir,
    ],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) {
    throw new Error(`mongorestore failed:\n${r.stderr || r.stdout}`);
  }
  console.log(r.stderr || r.stdout || 'mongorestore ok');
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    usage();
    return;
  }
  if (args.dumpOnly && args.restoreOnly) {
    throw new Error('Use only one of --dump-only / --restore-only');
  }

  const envFile = parseEnvFile(ENV_PATH);
  const localUri = resolveLocalUri(args);
  const localDbName = dbNameFromUri(localUri, 'goliathon-results');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dumpDir = args.dumpDir || path.join(DUMP_ROOT, stamp);

  const hasDump = !!which('mongodump');
  const hasRestore = !!which('mongorestore');
  console.log(`tools: mongodump=${hasDump ? 'yes' : 'no'} mongorestore=${hasRestore ? 'yes' : 'no'}`);
  console.log(`local: ${redactUri(localUri)} (db=${localDbName})`);

  if (!args.restoreOnly) {
    const prodUri = resolveProdUri(args, envFile);
    console.log(`prod:  ${redactUri(prodUri)}`);

    if (hasDump) {
      const preferred = dbNameFromUri(prodUri, null);
      const client = new MongoClient(prodUri, { serverSelectionTimeoutMS: 30000 });
      await client.connect();
      const dbName = await pickSourceDb(client, preferred);
      await client.close();
      console.log(`dumping ${dbName} via mongodump → ${dumpDir}`);
      const dbDumpDir = dumpWithCli(prodUri, dbName, dumpDir);
      fs.writeFileSync(
        path.join(dumpDir, '_meta.json'),
        JSON.stringify(
          { dbName, tool: 'mongodump', dumpDbDir: path.relative(ROOT, dbDumpDir), dumpedAt: new Date().toISOString() },
          null,
          2
        )
      );
    } else {
      const client = new MongoClient(prodUri, { serverSelectionTimeoutMS: 30000 });
      await client.connect();
      const preferred = dbNameFromUri(prodUri, null);
      const dbName = await pickSourceDb(client, preferred);
      console.log(`dumping ${dbName} via node driver → ${dumpDir}`);
      await dumpWithDriver(client, dbName, dumpDir);
      await client.close();
    }
  }

  if (args.dumpOnly) {
    console.log('dump-only complete:', dumpDir);
    return;
  }

  if (!args.force) {
    const ok = await askYes(
      `Replace local database "${localDbName}" with this dump? [y/N] `
    );
    if (!ok) {
      console.log('Aborted. Dump kept at', dumpDir);
      return;
    }
  }

  if (hasRestore && fs.existsSync(path.join(dumpDir, '_meta.json'))) {
    const meta = JSON.parse(fs.readFileSync(path.join(dumpDir, '_meta.json'), 'utf8'));
    if (meta.tool === 'mongodump') {
      const dumpDbDir = path.join(ROOT, meta.dumpDbDir);
      console.log(`restoring via mongorestore from ${dumpDbDir}`);
      restoreWithCli(localUri, dumpDbDir, localDbName);
      console.log('done');
      return;
    }
  }

  const local = new MongoClient(localUri, { serverSelectionTimeoutMS: 10000 });
  try {
    await local.connect();
  } catch (err) {
    throw new Error(
      `Cannot connect to local Mongo at ${redactUri(localUri)}. ` +
        `Start mongod (or set LOCAL_MONGODB_URI). Original: ${err.message}`
    );
  }
  console.log(`restoring via node driver from ${dumpDir}`);
  await restoreWithDriver(local, localDbName, dumpDir, { drop: true });
  await local.close();
  console.log('done');
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
