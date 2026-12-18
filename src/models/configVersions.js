var mongoose = require('mongoose');

// One document per published version of a config file (App Parameters, Course, Course Items).
// Old versions are kept so any of them can be made live again.
var configVersionSchema = new mongoose.Schema({
  slug: {
    type: String,
    required: true
  },
  version: {
    type: Number,
    required: true
  },
  content: {
    type: mongoose.Schema.Types.Mixed,
    required: true
  },
  note: {
    type: String,
    default: ''
  },
  isLive: {
    type: Boolean,
    default: false
  },
  uploadedAt: {
    type: Date,
    default: Date.now
  }
}, { collection: 'config_versions' });

// A version number can only be used once per file.
configVersionSchema.index({ slug: 1, version: 1 }, { unique: true });
// At most one live version per file.
configVersionSchema.index({ slug: 1 }, { unique: true, partialFilterExpression: { isLive: true } });

var configVersions = mongoose.model('configVersions', configVersionSchema);

module.exports = {configVersions};
