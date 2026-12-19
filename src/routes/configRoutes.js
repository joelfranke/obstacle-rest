// Config file hosting: versioned JSON files the apps download from fixed URLs.
//
// Public (apps):
//   GET  /config/app-parameters.json
//   GET  /config/course.json
//   GET  /config/course-items.json
//
// Admin (requires the same `k` token as /post-result and /obstacle-import):
//   GET  /config-admin/:slug                          list versions and which is live
//   GET  /config-admin/:slug/versions/:version        one version, with content
//   POST /config-admin/:slug/check                    validate an upload and compare to live
//   POST /config-admin/:slug/versions                 save an upload as a new version and make it live
//   POST /config-admin/:slug/versions/:version/activate  make an older version live (rollback)

var _ = require('lodash');
var {CONFIG_FILES, validateConfigContent} = require('../services/configFiles');

var MAX_NOTE_LENGTH = 500;

function isKnownSlug(slug) {
  return Object.prototype.hasOwnProperty.call(CONFIG_FILES, slug);
}

function parseVersion(value) {
  var version = Number(value);
  return Number.isInteger(version) && version > 0 ? version : null;
}

// Express does not catch errors thrown by async handlers in every case, so handle them here.
function handle(fn) {
  return async function (req, res) {
    try {
      await fn(req, res);
    } catch (e) {
      console.log('Config route failed:', req.method, req.originalUrl, e);
      res.status(500).send({ message: 'Something went wrong. Check the server logs.' });
    }
  };
}

module.exports = function registerConfigRoutes(app, deps) {
  var checkAuth = deps.checkAuth;
  var requireAdminApi = deps.requireAdminApi;
  var configVersions = deps.configVersions;

  // Makes one version live. The partial unique index allows only one live version per file,
  // so the current live version is cleared first.
  async function makeLive(slug, version) {
    await configVersions.updateMany({ slug: slug, isLive: true }, { $set: { isLive: false } });
    await configVersions.updateOne({ slug: slug, version: version }, { $set: { isLive: true } });
  }

  async function findLive(slug) {
    return configVersions.findOne({ slug: slug, isLive: true }).lean();
  }

  // Public read endpoints. Apps fetch these. Each response is the live content as-is.
  Object.keys(CONFIG_FILES).forEach(function (slug) {
    app.get(CONFIG_FILES[slug].publicPath, handle(async function (req, res) {
      var live = await findLive(slug);
      if (!live) {
        return res.status(404).send({ message: 'No live version is published for ' + slug + '.' });
      }
      // no-cache: clients must revalidate, so a publish is picked up on the next load.
      // Express adds an ETag, so unchanged files come back as 304 Not Modified.
      res.set('Cache-Control', 'no-cache');
      res.set('X-Config-Version', String(live.version));
      res.json(live.content);
    }));
  });

  // Admin endpoints. Mounted at both /admin/api/config and /config-admin (legacy alias).
  var express = require('express');
  var configAdminRouter = express.Router();

  if (requireAdminApi) {
    configAdminRouter.use(requireAdminApi);
  } else {
    configAdminRouter.use(async function (req, res, next) {
      try {
        var token = req.get('k');
        var allowed = token ? await checkAuth(token) : false;
        if (!allowed) {
          return res.status(401).send({ message: 'Invalid or missing token.' });
        }
        next();
      } catch (e) {
        console.log('Config auth check failed:', e);
        res.status(500).send({ message: 'Something went wrong. Check the server logs.' });
      }
    });
  }

  configAdminRouter.get('/:slug', handle(async function (req, res) {
    var slug = req.params.slug;
    if (!isKnownSlug(slug)) {
      return res.status(404).send({ message: 'Unknown config file.' });
    }
    var versions = await configVersions.find({ slug: slug }, { content: 0 }).sort({ version: -1 }).lean();
    var live = versions.find(function (v) { return v.isLive; });
    res.json({
      slug: slug,
      label: CONFIG_FILES[slug].label,
      publicPath: CONFIG_FILES[slug].publicPath,
      liveVersion: live ? live.version : null,
      versions: versions.map(function (v) {
        return { version: v.version, note: v.note, uploadedAt: v.uploadedAt, isLive: !!v.isLive };
      })
    });
  }));

  configAdminRouter.get('/:slug/versions/:version', handle(async function (req, res) {
    var slug = req.params.slug;
    var version = parseVersion(req.params.version);
    if (!isKnownSlug(slug) || version === null) {
      return res.status(404).send({ message: 'Unknown config file or version.' });
    }
    var doc = await configVersions.findOne({ slug: slug, version: version }).lean();
    if (!doc) {
      return res.status(404).send({ message: 'Version not found.' });
    }
    res.json({
      slug: slug,
      version: doc.version,
      note: doc.note,
      uploadedAt: doc.uploadedAt,
      isLive: !!doc.isLive,
      content: doc.content
    });
  }));

  // Validates an upload and reports whether it differs from the live version. Saves nothing.
  configAdminRouter.post('/:slug/check', handle(async function (req, res) {
    var slug = req.params.slug;
    if (!isKnownSlug(slug)) {
      return res.status(404).send({ message: 'Unknown config file.' });
    }
    var content = (req.body || {}).content;
    var error = validateConfigContent(slug, content);
    if (error) {
      return res.status(400).send({ message: error });
    }
    var live = await findLive(slug);
    res.json({
      valid: true,
      liveVersion: live ? live.version : null,
      unchanged: !!live && _.isEqual(live.content, content)
    });
  }));

  // Saves an upload as the next version and makes it live.
  configAdminRouter.post('/:slug/versions', handle(async function (req, res) {
    var slug = req.params.slug;
    if (!isKnownSlug(slug)) {
      return res.status(404).send({ message: 'Unknown config file.' });
    }
    var body = req.body || {};
    var content = body.content;
    var note = typeof body.note === 'string' ? body.note.trim() : '';
    if (note.length > MAX_NOTE_LENGTH) {
      return res.status(400).send({ message: 'Note must be ' + MAX_NOTE_LENGTH + ' characters or fewer.' });
    }
    var error = validateConfigContent(slug, content);
    if (error) {
      return res.status(400).send({ message: error });
    }

    var live = await findLive(slug);
    if (live && _.isEqual(live.content, content)) {
      return res.json({ status: 'unchanged', version: live.version });
    }

    var latest = await configVersions.findOne({ slug: slug }).sort({ version: -1 }).lean();
    var version = latest ? latest.version + 1 : 1;
    try {
      await configVersions.create({
        slug: slug,
        version: version,
        content: content,
        note: note,
        isLive: false,
        uploadedAt: new Date()
      });
    } catch (e) {
      if (e.code === 11000) {
        return res.status(409).send({ message: 'Another publish for this file happened at the same time. Try again.' });
      }
      throw e;
    }
    await makeLive(slug, version);
    res.status(201).json({ status: 'published', version: version });
  }));

  // Makes an existing version live again. This is how rollback works.
  configAdminRouter.post('/:slug/versions/:version/activate', handle(async function (req, res) {
    var slug = req.params.slug;
    var version = parseVersion(req.params.version);
    if (!isKnownSlug(slug) || version === null) {
      return res.status(404).send({ message: 'Unknown config file or version.' });
    }
    var doc = await configVersions.findOne({ slug: slug, version: version }).lean();
    if (!doc) {
      return res.status(404).send({ message: 'Version not found.' });
    }
    if (doc.isLive) {
      return res.json({ status: 'already-live', version: version });
    }
    await makeLive(slug, version);
    res.json({ status: 'activated', version: version });
  }));

  app.use('/admin/api/config', configAdminRouter);
  app.use('/config-admin', configAdminRouter);
};
