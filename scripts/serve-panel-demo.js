#!/usr/bin/env node
'use strict';

/** D7 panel demo：零依赖静态服务器，默认 http://127.0.0.1:4173/ 服务 build 目录。 */

var http = require('node:http');
var fs = require('node:fs');
var path = require('node:path');

var root = path.resolve(__dirname, '..', 'static', 'panel', 'build');
var port = Number(process.env.PORT) || 4173;
var MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

var server = http.createServer(function (req, res) {
  var urlPath;
  try {
    urlPath = decodeURIComponent(String(req.url || '/').split('?')[0]);
  } catch (_err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad request');
  }
  if (urlPath === '/') urlPath = '/index.html';
  var target = path.resolve(root, '.' + urlPath);
  if (target !== root && target.indexOf(root + path.sep) !== 0) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }
  fs.readFile(target, function (err, data) {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found: ' + urlPath);
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.listen(port, function () {
  console.log('[serve-panel-demo] serving ' + root);
  console.log('[serve-panel-demo] open http://127.0.0.1:' + port + '/');
});
