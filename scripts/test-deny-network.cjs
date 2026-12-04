// Preload for isolated tests. Native/API behavior must be mocked explicitly.
// Deny sockets even if a missing mock otherwise falls back to production URLs.
const net = require('node:net');
net.Socket.prototype.connect = function denyTestNetwork() {
  throw new Error('Network is disabled for isolated tests. Mock the request or use the separate loopback integration harness.');
};
