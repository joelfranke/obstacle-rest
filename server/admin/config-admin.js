var TOKEN_KEY = 'configAdminToken';
var MAX_DIFF_ROWS = 300;

var state = {
  slug: null,
  label: null,
  live: null,      // response from GET /config-admin/:slug
  upload: null,    // { fileName, content } parsed from the chosen JSON file
  check: null      // response from POST /config-admin/:slug/check
};

function getToken() {
  return sessionStorage.getItem(TOKEN_KEY) || '';
}

function setStatus(message, type) {
  $('#status').text(message).removeClass('success error info').addClass(type).show();
}

function errorMessage(xhr, fallback) {
  if (xhr && xhr.status === 401) {
    return 'Admin token was rejected. Enter it again.';
  }
  if (xhr && xhr.responseJSON && xhr.responseJSON.message) {
    return xhr.responseJSON.message;
  }
  return fallback;
}

function api(method, path, body) {
  var options = {
    url: location.origin + path,
    method: method,
    beforeSend: function (request) {
      request.setRequestHeader('k', getToken());
    }
  };
  if (body !== undefined) {
    options.contentType = 'application/json';
    options.data = JSON.stringify(body);
  }
  return $.ajax(options);
}

// ---- Diff ---------------------------------------------------------------

// Turns a JSON value into { path: value } pairs so two files can be compared line by line.
// Array items that have a name get it in the path, so course items are easy to find.
function flatten(value, path, out) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out[path] = '[]';
      return out;
    }
    value.forEach(function (item, i) {
      var isNamed = item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.name === 'string';
      flatten(item, path + '[' + i + ']' + (isNamed ? ' (' + item.name + ')' : ''), out);
    });
    return out;
  }
  if (value !== null && typeof value === 'object') {
    var keys = Object.keys(value);
    if (keys.length === 0) {
      out[path] = '{}';
      return out;
    }
    keys.forEach(function (key) {
      flatten(value[key], path ? path + '.' + key : key, out);
    });
    return out;
  }
  out[path] = JSON.stringify(value);
  return out;
}

function diffContent(oldContent, newContent) {
  var oldFlat = oldContent === null ? Object.create(null) : flatten(oldContent, '', Object.create(null));
  var newFlat = flatten(newContent, '', Object.create(null));
  var rows = [];

  Object.keys(newFlat).forEach(function (path) {
    if (!(path in oldFlat)) {
      rows.push({ type: 'added', path: path, oldValue: '', newValue: newFlat[path] });
    } else if (oldFlat[path] !== newFlat[path]) {
      rows.push({ type: 'changed', path: path, oldValue: oldFlat[path], newValue: newFlat[path] });
    }
  });
  Object.keys(oldFlat).forEach(function (path) {
    if (!(path in newFlat)) {
      rows.push({ type: 'removed', path: path, oldValue: oldFlat[path], newValue: '' });
    }
  });
  return rows;
}

function renderDiff(rows) {
  var counts = { added: 0, changed: 0, removed: 0 };
  rows.forEach(function (row) { counts[row.type]++; });

  $('#diff-summary').text(rows.length
    ? counts.changed + ' changed, ' + counts.added + ' added, ' + counts.removed + ' removed.'
    : 'No differences from the live version.');

  var $body = $('#diff-body').empty();
  rows.slice(0, MAX_DIFF_ROWS).forEach(function (row) {
    $body.append($('<tr>').addClass(row.type).append(
      $('<td>').text(row.type),
      $('<td>').text(row.path),
      $('<td>').text(row.oldValue),
      $('<td>').text(row.newValue)
    ));
  });

  if (rows.length > MAX_DIFF_ROWS) {
    $('#diff-more').text('Showing the first ' + MAX_DIFF_ROWS + ' of ' + rows.length + ' differences.').show();
  } else {
    $('#diff-more').hide();
  }
}

// ---- Versions -----------------------------------------------------------

function loadVersions() {
  state.slug = $('#file-select').val();
  return api('GET', '/config-admin/' + state.slug).done(function (data) {
    state.live = data;
    state.label = data.label;
    renderVersions(data);
  }).fail(function (xhr) {
    setStatus(errorMessage(xhr, 'Could not load versions.'), 'error');
  });
}

function renderVersions(data) {
  $('#live-status').text(data.liveVersion
    ? 'Live: version ' + data.liveVersion
    : 'Nothing is live yet.');
  $('#live-status').toggleClass('live', data.liveVersion !== null);
  $('#public-url').attr('href', data.publicPath).text(data.publicPath);

  var $body = $('#versions-body').empty();
  if (data.versions.length === 0) {
    $body.append($('<tr>').append($('<td colspan="5">').text('No versions yet.')));
    return;
  }
  data.versions.forEach(function (v) {
    var $button = $('<button type="button">').text('Make live').prop('disabled', v.isLive);
    $button.on('click', function () { activateVersion(v.version); });
    $body.append($('<tr>').append(
      $('<td>').text(v.version),
      $('<td>').text(new Date(v.uploadedAt).toLocaleString()),
      $('<td>').text(v.note || ''),
      $('<td>').text(v.isLive ? 'LIVE' : '').toggleClass('live', v.isLive),
      $('<td>').append($button)
    ));
  });
}

function activateVersion(version) {
  if (!window.confirm('Make version ' + version + ' of ' + state.label + ' live? Apps get it on their next load.')) {
    return;
  }
  api('POST', '/config-admin/' + state.slug + '/versions/' + version + '/activate').done(function () {
    setStatus('Version ' + version + ' of ' + state.label + ' is now live.', 'success');
    loadVersions();
  }).fail(function (xhr) {
    setStatus(errorMessage(xhr, 'Could not make that version live.'), 'error');
  });
}

// ---- Upload and publish -------------------------------------------------

function clearUpload() {
  state.upload = null;
  state.check = null;
  $('#json-file').val('');
  $('#note').val('');
  $('#diff-summary').text('');
  $('#diff-body').empty();
  $('#diff-more').hide();
  $('#publish-button').prop('disabled', true);
}

function liveContent() {
  if (!state.check || !state.check.liveVersion) {
    return $.Deferred().resolve(null).promise();
  }
  return api('GET', '/config-admin/' + state.slug + '/versions/' + state.check.liveVersion)
    .then(function (doc) { return doc.content; });
}

// Validates the chosen file on the server, then shows what would change.
function checkUpload() {
  api('POST', '/config-admin/' + state.slug + '/check', { content: state.upload.content })
    .then(function (check) {
      state.check = check;
      return liveContent();
    })
    .done(function (oldContent) {
      renderDiff(diffContent(oldContent, state.upload.content));

      if (state.check.unchanged) {
        setStatus('This file is identical to live version ' + state.check.liveVersion + '. Nothing to publish.', 'info');
        $('#publish-button').prop('disabled', true);
      } else {
        var base = state.check.liveVersion
          ? 'Replaces live version ' + state.check.liveVersion + '.'
          : 'This is the first version for this file.';
        setStatus('File is valid. ' + base + ' Review the changes, then publish.', 'success');
        $('#publish-button').prop('disabled', false);
      }
    })
    .fail(function (xhr) {
      clearUpload();
      setStatus(errorMessage(xhr, 'Could not check this file.'), 'error');
    });
}

function publish() {
  if (!state.upload || !state.check || state.check.unchanged) {
    return;
  }
  if (!window.confirm('Publish ' + state.upload.fileName + ' as the new live ' + state.label + '?')) {
    return;
  }
  $('#publish-button').prop('disabled', true);
  api('POST', '/config-admin/' + state.slug + '/versions', {
    content: state.upload.content,
    note: $('#note').val().trim()
  }).done(function (result) {
    setStatus('Published version ' + result.version + ' of ' + state.label + '. It is now live.', 'success');
    clearUpload();
    loadVersions();
  }).fail(function (xhr) {
    setStatus(errorMessage(xhr, 'Publish failed.'), 'error');
    $('#publish-button').prop('disabled', false);
  });
}

$(document).ready(function () {
  $('#save-token').on('click', function () {
    var token = $('#token').val().trim();
    if (!token) {
      return;
    }
    sessionStorage.setItem(TOKEN_KEY, token);
    $('#token').val('');
    loadVersions();
  });

  $('#file-select').on('change', function () {
    clearUpload();
    loadVersions();
  });

  $('#json-file').on('change', function (e) {
    clearUpload();
    var file = e.target.files[0];
    if (!file) {
      return;
    }
    var reader = new FileReader();
    reader.onload = function (event) {
      var parsed;
      try {
        parsed = JSON.parse(event.target.result);
      } catch (err) {
        setStatus('That file is not valid JSON: ' + err.message, 'error');
        return;
      }
      state.upload = { fileName: file.name, content: parsed };
      checkUpload();
    };
    reader.readAsText(file);
  });

  $('#publish-button').on('click', publish);

  if (getToken()) {
    loadVersions();
  } else {
    setStatus('Enter the admin token to continue.', 'info');
  }
});
