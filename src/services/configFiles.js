// Definitions for the config files the apps download from the server.
// Each entry says where the file is served and what shape an upload must have.

var COURSE_ITEM_TYPES = ['line', 'polygon', 'point', 'none'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// [longitude, latitude]
function isCoordinatePair(value) {
  return Array.isArray(value) &&
    value.length === 2 &&
    value.every(function (n) { return typeof n === 'number' && Number.isFinite(n); }) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90;
}

function isCoordinateList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isCoordinatePair);
}

function validateAppParameters(content) {
  if (!isPlainObject(content.parameters)) {
    return 'Expected a "parameters" object.';
  }
  var keys = Object.keys(content.parameters);
  for (var i = 0; i < keys.length; i++) {
    var value = content.parameters[keys[i]];
    if (['string', 'number', 'boolean'].indexOf(typeof value) === -1) {
      return 'parameters.' + keys[i] + ' must be a string, number, or boolean.';
    }
  }
  return null;
}

function validateCourse(content) {
  if (!Array.isArray(content.course) || content.course.length < 2) {
    return 'Expected a "course" array with at least 2 coordinates.';
  }
  for (var i = 0; i < content.course.length; i++) {
    if (!isCoordinatePair(content.course[i])) {
      return 'course[' + i + '] must be [longitude, latitude].';
    }
  }
  return null;
}

function validateCourseItems(content) {
  if (!Array.isArray(content.features)) {
    return 'Expected a "features" array.';
  }
  for (var i = 0; i < content.features.length; i++) {
    var feature = content.features[i];
    var where = 'features[' + i + ']';
    if (!isPlainObject(feature) || typeof feature.name !== 'string' || feature.name === '') {
      return where + ' needs a name.';
    }
    where += ' (' + feature.name + ')';
    if (COURSE_ITEM_TYPES.indexOf(feature.type) === -1) {
      return where + ' type must be one of: ' + COURSE_ITEM_TYPES.join(', ') + '.';
    }
    var coordinate = feature.coordinate;
    if (feature.type === 'point' && !isCoordinatePair(coordinate)) {
      return where + ' is a point, so coordinate must be [longitude, latitude].';
    }
    if (feature.type === 'line' && (!isCoordinateList(coordinate) || coordinate.length < 2)) {
      return where + ' is a line, so coordinate must be a list of at least 2 [longitude, latitude] pairs.';
    }
    if (feature.type === 'polygon' && (!isCoordinateList(coordinate) || coordinate.length < 3)) {
      return where + ' is a polygon, so coordinate must be a list of at least 3 [longitude, latitude] pairs.';
    }
    if (feature.type === 'none' && !isCoordinatePair(coordinate) && !isCoordinateList(coordinate)) {
      return where + ' coordinate must be a [longitude, latitude] pair or a list of pairs.';
    }
  }
  return null;
}

var CONFIG_FILES = {
  'app-parameters': {
    label: 'App Parameters',
    publicPath: '/config/app-parameters.json',
    validate: validateAppParameters
  },
  'course': {
    label: 'Course',
    publicPath: '/config/course.json',
    validate: validateCourse
  },
  'course-items': {
    label: 'Course Items',
    publicPath: '/config/course-items.json',
    validate: validateCourseItems
  }
};

// Returns an error message, or null if the content is acceptable for this file.
function validateConfigContent(slug, content) {
  if (!isPlainObject(content)) {
    return 'The file must contain a JSON object.';
  }
  return CONFIG_FILES[slug].validate(content);
}

module.exports = {CONFIG_FILES, validateConfigContent};
