// Targeted core-js polyfills for the mimOE (Duktape) JavaScript runtime.
// Babel transpiles syntax to ES5; these add the few built-ins the code relies on.
require('core-js/modules/es.promise');
require('core-js/modules/es.promise.finally');
require('core-js/modules/es.symbol');
require('core-js/modules/es.symbol.description');
require('core-js/modules/es.symbol.iterator');
require('core-js/modules/es.array.iterator');
require('core-js/modules/es.array.from');
require('core-js/modules/es.array.find');
require('core-js/modules/es.array.includes');
require('core-js/modules/es.array.fill');
require('core-js/modules/es.array.is-array');
require('core-js/modules/es.string.iterator');
require('core-js/modules/es.string.includes');
require('core-js/modules/es.string.starts-with');
require('core-js/modules/es.string.trim');
require('core-js/modules/es.object.assign');
require('core-js/modules/es.object.entries');
require('core-js/modules/es.object.values');
require('core-js/modules/es.map');
require('core-js/modules/es.set');
require('core-js/modules/es.json.stringify');
require('core-js/modules/es.regexp.exec');
require('core-js/modules/es.string.replace');
require('core-js/modules/es.string.split');
require('core-js/modules/es.string.match');
