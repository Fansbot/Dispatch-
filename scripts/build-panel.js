#!/usr/bin/env node
'use strict';

/**
 * D7 panel build (R2 fix)：零框架 + esbuild 真 @forge/bridge 桥接。
 *
 * 1) src/ 下的 UMD 逻辑文件同步到 static/panel/（保证本地双击 index.html 可用）；
 * 2) esbuild 把 static/panel/bridgeEntry.js bundle 成 forgeBridge.js
 *    （同时产出到 static/panel/ 供本地直接开、static/panel/build/ 供 Forge resources）；
 * 3) index.html / panel.css / panelApp.js / forgeBridge.js / 各 UMD 同步进 build/。
 *
 * index.html 零内联 script/style，加载顺序：forgeBridge.js -> UMD libs -> panelApp.js。
 */
var fs = require('node:fs');
var path = require('node:path');
var esbuild = require('esbuild');

var root = path.resolve(__dirname, '..');
var panelDir = path.join(root, 'static', 'panel');
var buildDir = path.join(panelDir, 'build');
var UMD = ['panelState.js', 'evidenceCard.js', 'loadGate.js', 'panelMock.js', 'panelDemo.js', 'demoSeedData.js'];
var ASSETS = ['index.html', 'panel.css', 'panelApp.js', 'forgeBridge.js'].concat(UMD);

function mustExist(file) {
  if (!fs.existsSync(file)) {
    throw new Error('[build:panel] missing source file: ' + file);
  }
}

function main() {
  mustExist(path.join(panelDir, 'index.html'));
  mustExist(path.join(panelDir, 'panel.css'));
  mustExist(path.join(panelDir, 'panelApp.js'));
  mustExist(path.join(panelDir, 'bridgeEntry.js'));
  UMD.forEach(function (name) { mustExist(path.join(root, 'src', name)); });

  fs.mkdirSync(buildDir, { recursive: true });

  // 1) src UMD -> static/panel（本地直开预览）
  UMD.forEach(function (name) {
    var from = path.join(root, 'src', name);
    var to = path.join(panelDir, name);
    fs.copyFileSync(from, to);
    console.log('[build:panel] sync src/' + name + ' -> static/panel/' + name);
  });

  // 2) esbuild bundle @forge/bridge -> static/panel/forgeBridge.js（本地 + Forge 双份同源）
  esbuild.buildSync({
    entryPoints: [path.join(panelDir, 'bridgeEntry.js')],
    outfile: path.join(panelDir, 'forgeBridge.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2018'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  console.log('[build:panel] esbuild bridgeEntry.js -> static/panel/forgeBridge.js');

  // 3) static/panel 资产 -> build（Forge resources.panel-ui 指向该目录）
  ASSETS.forEach(function (name) {
    var from = path.join(panelDir, name);
    var to = path.join(buildDir, name);
    mustExist(from);
    fs.copyFileSync(from, to);
    console.log('[build:panel] static/panel/' + name + ' -> static/panel/build/' + name);
  });

  console.log('[build:panel] OK — ' + ASSETS.length + ' assets in static/panel/build');
}

main();
