// A new entry URL replaces the cached worker from unpacked installs that predate
// resolution.js. Chrome can activate the replacement after the startup event.
'use strict';
importScripts('background.js');

// An open extension page (including a restored settings tab) can keep the old worker alive.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(sync({checkTabs: true})));
