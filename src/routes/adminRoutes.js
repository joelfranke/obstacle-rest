'use strict';

const express = require('express');
const path = require('path');

function handle(fn) {
  return async function (req, res) {
    try {
      await fn(req, res);
    } catch (e) {
      console.log('Admin route failed:', req.method, req.originalUrl, e);
      res.status(500).json({ message: 'Something went wrong. Check the server logs.' });
    }
  };
}

function isValidCoordinate(coord) {
  if (coord === null || coord === undefined) return true;
  if (!Array.isArray(coord) || coord.length !== 2) return false;
  const lng = Number(coord[0]);
  const lat = Number(coord[1]);
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    Math.abs(lng) <= 180 &&
    Math.abs(lat) <= 90
  );
}

function normalizeObstacleForClient(doc) {
  const obj = doc.toObject ? doc.toObject() : Object.assign({}, doc);
  const desc =
    obj.description !== undefined && obj.description !== null
      ? obj.description
      : obj.obstacleDescription !== undefined && obj.obstacleDescription !== null
        ? obj.obstacleDescription
        : '';
  const scored =
    obj.scored !== undefined
      ? Boolean(obj.scored)
      : obj.recordable !== undefined
        ? Boolean(obj.recordable)
        : true;
  return {
    _id: obj._id,
    sequence: obj.sequence !== undefined && obj.sequence !== null ? Number(obj.sequence) : null,
    name: obj.name || '',
    version: obj.version || '',
    attemptsAllowed: obj.attemptsAllowed !== undefined && obj.attemptsAllowed !== null ? Number(obj.attemptsAllowed) : 1,
    description: desc,
    rules: obj.rules || '',
    scored: scored,
    sponsor: obj.sponsor || '',
    coordinate: Array.isArray(obj.coordinate) && obj.coordinate.length === 2
      ? [Number(obj.coordinate[0]), Number(obj.coordinate[1])]
      : null,
  };
}

function raceCloseTimestamp(timeDate) {
  const closedAt = timeDate.format(new Date(), 'h:mm:ss A');
  return closedAt.replace('a.m.', 'AM').replace('p.m.', 'PM');
}

function hasNoDeviceTime(field) {
  return { [field + '.deviceTime']: { $in: [null, ''] } };
}

module.exports = function registerAdminRoutes(app, deps) {
  const {
    adminAuth,
    Participant,
    eventResults,
    obstacles,
    Scoring,
    teamScoring,
    timeDate,
    updateScore,
    countObstacles,
    importObstaclesHandler,
  } = deps;

  const router = express.Router();
  const adminDir = path.join(__dirname, '..', '..', 'server', 'admin');

  // Force HTTPS for /admin pages when behind a TLS-terminating proxy (e.g. Heroku)
  router.use((req, res, next) => {
    if (req.get('x-forwarded-proto') === 'http' && req.method === 'GET') {
      return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
    }
    next();
  });

  // Registration fields (gender, group, team) and isDavid live on both the participant and the score
  // record. updateScore() only copies the registration fields when a score record is first created,
  // so this copies them across explicitly and then recalculates the score.
  async function syncParticipantToScore(bibNo) {
    if (bibNo === undefined || bibNo === null || bibNo === '') return;
    const participant = await Participant.findOne({ bibNo: Number(bibNo) }).lean();
    if (!participant) return;
    const scoreUpdate = {
      gender: participant.gender,
      group: participant.group,
      teamID: participant.teamID || null,
    };
    if (typeof participant.isDavid === 'boolean') scoreUpdate.isDavid = participant.isDavid;
    await Scoring.updateMany({ bibNo: Number(bibNo) }, { $set: scoreUpdate });
    await updateScore(Number(bibNo));
  }

  // Shared static assets (CSS, JS, SVG icons) — public so login page can load them
  router.use('/assets', express.static(path.join(adminDir, 'assets')));

  // Login page & auth endpoints
  router.get('/login', (req, res) => {
    if (adminAuth.getSession(req)) {
      return res.redirect('/admin/');
    }
    res.sendFile(path.join(adminDir, 'login.html'));
  });
  router.post('/api/login', adminAuth.handleLogin);
  router.post('/api/logout', adminAuth.handleLogout);
  router.get('/api/session', adminAuth.handleSession);

  // Protected admin pages
  const pageMap = {
    '/': 'index.html',
    '/registrations': 'registrations.html',
    '/scoring': 'scoring.html',
    '/obstacles': 'obstacles.html',
    '/config': 'config.html',
  };

  Object.keys(pageMap).forEach((routePath) => {
    router.get(routePath, adminAuth.requireAdminPage, (req, res) => {
      res.sendFile(path.join(adminDir, pageMap[routePath]));
    });
  });

  // Redirect legacy .html paths under /admin
  router.get('/index.html', (req, res) => res.redirect(301, '/admin/'));
  router.get('/obstacles.html', (req, res) => res.redirect(301, '/admin/obstacles'));
  router.get('/config.html', (req, res) => res.redirect(301, '/admin/config'));

  // Everything else under /admin/api requires admin auth (session cookie or k token)
  router.use('/api', adminAuth.requireAdminApi);

  // Analytics
  router.get('/api/analytics', handle(async (req, res) => {
    const [registered, checkedIn, checkedInFinished, checkedInStarted] = await Promise.all([
      Participant.countDocuments({}),
      Participant.countDocuments({ bibNo: { $ne: null } }),
      Participant.countDocuments({ bibNo: { $ne: null }, 'finishTime.deviceTime': { $nin: [null, ''] } }),
      Participant.countDocuments({ bibNo: { $ne: null }, 'startTime.deviceTime': { $nin: [null, ''] } }),
    ]);
    const checkedInPercent = registered > 0 ? (checkedIn / registered) * 100 : 0;
    const checkedInFinishedPercent = checkedInStarted > 0 ? (checkedInFinished / checkedInStarted) * 100 : 0;
    res.json({
      registered,
      checkedIn,
      newRegistrations: registered,
      checkedInPercent,
      checkedInFinished,
      checkedInStarted,
      checkedInFinishedPercent,
    });
  }));

  // Participant search
  router.get('/api/participants', handle(async (req, res) => {
    const { lastName, bday, bibNo, id } = req.query;
    let query = {};
    if (id) {
      query = { _id: id };
    } else if (bibNo) {
      query = { bibNo: Number(bibNo) };
    } else if (lastName) {
      const escaped = String(lastName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query = { lastName: { $regex: escaped, $options: 'i' } };
    } else if (bday) {
      query = { birthdate: bday };
    } else {
      return res.status(400).json({ message: 'Provide lastName, bday, bibNo, or id.' });
    }
    const participants = await Participant.find(query).lean();
    res.json({ participants });
  }));

  // Update participant registration
  router.put('/api/participants/:id', handle(async (req, res) => {
    const body = req.body || {};
    const update = {
      gender: body.gender,
      birthdate: body.birthdate !== undefined ? body.birthdate : body.birthday,
      group: body.group,
    };
    if (body.bibNo !== undefined && body.bibNo !== '' && body.bibNo !== null) {
      update.bibNo = Number(body.bibNo);
    }
    if (body.teamID !== undefined && body.teamID !== '' && body.teamID !== null) {
      update.teamID = body.teamID;
    }
    const doc = await Participant.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
    if (!doc) return res.status(404).json({ message: 'Participant not found.' });
    await syncParticipantToScore(doc.bibNo);
    res.json({ message: 'updated', participant: doc });
  }));

  // Update an individual obstacle result
  router.put('/api/results/:id', handle(async (req, res) => {
    const body = req.body || {};
    const tier = Number(body.tier);
    const success = Boolean(body.success);
    const countScore = Boolean(body.countScore);
    let points = 0;
    if (success && countScore) {
      if (tier === 1) points = 1;
      else if (tier === 2) points = 3;
      else if (tier === 3) points = 5;
    }
    const update = {
      obstID: Number(body.obstID),
      tier,
      success,
      countScore,
      points,
    };
    const doc = await eventResults.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
    if (!doc) return res.status(404).json({ message: 'Result not found.' });
    if (body.bibNo) {
      updateScore(body.bibNo);
    }
    res.json({ message: 'updated', result: doc });
  }));

  // Update gender / group / team / isDavid. Writes to the participant (source of truth), then syncs the score.
  router.put('/api/scores/:id', handle(async (req, res) => {
    const body = req.body || {};
    if (body.isDavid !== undefined && typeof body.isDavid !== 'boolean') {
      return res.status(400).json({ message: 'isDavid must be a boolean.' });
    }
    const score = await Scoring.findById(req.params.id).lean();
    if (!score) return res.status(404).json({ message: 'Score record not found.' });

    const participantUpdate = {};
    if (body.isDavid !== undefined) participantUpdate.isDavid = body.isDavid;
    if (body.gender !== undefined) participantUpdate.gender = body.gender;
    if (body.group !== undefined) participantUpdate.group = body.group;
    if (body.teamID !== undefined) {
      const team = typeof body.teamID === 'string' ? body.teamID.trim() : '';
      participantUpdate.teamID = team || null;
    }

    await Participant.updateMany({ bibNo: score.bibNo }, { $set: participantUpdate });
    await syncParticipantToScore(score.bibNo);

    const doc = await Scoring.findById(req.params.id).lean();
    res.json({ message: 'updated', score: doc });
  }));

  // Close race day (replaces /endofracebutton)
  router.post('/api/race/close', handle(async (req, res) => {
    const closedAt = raceCloseTimestamp(timeDate);
    const scoreUpdate = { progress: 'Course Complete', next: 99.0 };
    const obstacleCount = Number(process.env.totalObstacleCount);
    if (isFinite(obstacleCount)) {
      scoreUpdate.obstaclesCompleted = obstacleCount;
    }
    const checkedIn = { bibNo: { $ne: null } };
    await Promise.all([
      Scoring.updateMany({ g8: { $ne: true } }, { $set: scoreUpdate }),
      Participant.updateMany(
        Object.assign({}, checkedIn, hasNoDeviceTime('startTime')),
        { $set: { startTime: { deviceTime: closedAt, bibFromBand: false } } }
      ),
      Participant.updateMany(
        Object.assign({}, checkedIn, hasNoDeviceTime('finishTime')),
        { $set: { finishTime: { deviceTime: closedAt, bibFromBand: false } } }
      ),
      teamScoring.updateMany({}, { $set: { onCourse: 0 } }),
    ]);
    res.json({ message: 'Race day complete.' });
  }));

  // Obstacles: list all (sorted by sequence)
  router.get('/api/obstacles', handle(async (req, res) => {
    const docs = await obstacles.find({}).lean();
    const list = docs.map(normalizeObstacleForClient).sort((a, b) => {
      const sa = a.sequence === null ? 9999 : a.sequence;
      const sb = b.sequence === null ? 9999 : b.sequence;
      if (sa !== sb) return sa - sb;
      return a.name.localeCompare(b.name);
    });
    res.json({ obstacles: list });
  }));

  // Obstacles: bulk save (update by _id or create new; mirrors legacy fields)
  router.put('/api/obstacles', handle(async (req, res) => {
    const list = req.body && req.body.obstacles;
    if (!Array.isArray(list)) {
      return res.status(400).json({ message: 'Expected an "obstacles" array.' });
    }

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item.name !== 'string' || !item.name.trim()) {
        return res.status(400).json({ message: 'Obstacle #' + (i + 1) + ' is missing a name.' });
      }
      if (!isValidCoordinate(item.coordinate)) {
        return res.status(400).json({
          message: 'Obstacle "' + item.name + '" has an invalid coordinate. Expected [longitude, latitude].',
        });
      }
    }

    const saved = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const desc = typeof item.description === 'string' ? item.description : '';
      const scored = item.scored !== undefined ? Boolean(item.scored) : true;
      const coord = Array.isArray(item.coordinate) && item.coordinate.length === 2
        ? [Number(item.coordinate[0]), Number(item.coordinate[1])]
        : null;
      const seq = item.sequence !== undefined && item.sequence !== null && item.sequence !== ''
        ? Number(item.sequence)
        : null;
      const attempts = Number(item.attemptsAllowed);

      const fields = {
        name: item.name.trim(),
        sequence: seq,
        version: typeof item.version === 'string' ? item.version : '',
        attemptsAllowed: Number.isFinite(attempts) && attempts >= 1 ? attempts : 1,
        description: desc,
        obstacleDescription: desc,
        rules: typeof item.rules === 'string' ? item.rules : '',
        scored: scored,
        recordable: scored,
        sponsor: typeof item.sponsor === 'string' ? item.sponsor : '',
        coordinate: coord,
      };

      if (item._id) {
        const updated = await obstacles.findByIdAndUpdate(
          item._id,
          { $set: fields },
          { new: true, strict: false }
        ).lean();
        if (updated) saved.push(normalizeObstacleForClient(updated));
      } else {
        const created = await obstacles.create(fields);
        // Mirror legacy fields outside strict schema too
        await obstacles.collection.updateOne(
          { _id: created._id },
          { $set: { obstacleDescription: desc, recordable: scored } }
        );
        saved.push(normalizeObstacleForClient(created));
      }
    }

    if (countObstacles) {
      countObstacles();
    }

    res.json({ message: 'Obstacles saved.', obstacles: saved });
  }));

  // Obstacles: delete one by _id
  router.delete('/api/obstacles/:id', handle(async (req, res) => {
    const deleted = await obstacles.findByIdAndDelete(req.params.id).lean();
    if (!deleted) {
      return res.status(404).json({ message: 'Obstacle not found.' });
    }
    if (countObstacles) {
      countObstacles();
    }
    res.json({ message: 'Obstacle deleted.', id: req.params.id });
  }));

  // Obstacles: JSON import (delegates to existing import handler)
  if (importObstaclesHandler) {
    router.post('/api/obstacles/import', importObstaclesHandler);
  }

  app.use('/admin', router);

  // Redirect old admin page URLs to /admin/*
  app.use('/update-reg', (req, res) => res.redirect(301, '/admin/registrations'));
  app.use('/scoringadmin', (req, res) => res.redirect(301, '/admin/scoring'));
  app.use('/update-score', (req, res) => res.redirect(301, '/admin/scoring'));
  app.use('/update-group', (req, res) => res.redirect(301, '/admin/scoring'));
};
