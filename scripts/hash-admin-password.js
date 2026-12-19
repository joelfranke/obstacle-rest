#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const readline = require('readline');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return 'scrypt$' + salt + '$' + derived;
}

function printResult(password) {
  if (!password || password.length < 8) {
    console.error('Password must be at least 8 characters.');
    process.exit(1);
  }
  const hash = hashPassword(password);
  const secret = crypto.randomBytes(32).toString('hex');
  console.log('\nAdd these to your .env or Heroku config vars:\n');
  console.log('ADMIN_USERNAME=admin');
  console.log('ADMIN_PASSWORD_HASH=' + hash);
  console.log('SESSION_SECRET=' + secret);
  console.log('');
}

if (require.main === module) {
  const arg = process.argv[2];
  if (arg) {
    printResult(arg);
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Enter admin password to hash: ', function (answer) {
      rl.close();
      printResult(answer);
    });
  }
}

module.exports = { hashPassword };
