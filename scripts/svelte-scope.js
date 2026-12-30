'use strict';
// scripts/svelte-scope.js — short names for the classes that keep the styles of one Svelte component to itself.
//
// Measured 2026-12-27: `svelte-1ikukxw` and its like stood 8,431 times in the shipped scripts and style sheets, 103 different ones.
// Five characters instead of about fourteen save some 74 KB without leaving anything out. The name comes from the path of the
// component inside the repository, so the same source gives the same files on every machine.
const { createHash } = require('crypto');
const path = require('path');

/** `cssHash` for the Svelte compiler. Two components of one build never share a name: that would mix their styles, so it stops the build. */
function shortScopes(root) {
  const owners = new Map();
  return ({ filename }) => {
    const file = path.relative(root, filename).split(path.sep).join('/');
    // The underscore keeps it apart from every class that is written by hand.
    const name = `_${parseInt(createHash('sha256').update(file).digest('hex').slice(0, 12), 16).toString(36).slice(-4).padStart(4, '0')}`;
    const owner = owners.get(name);
    if (owner !== undefined && owner !== file) throw new Error(`${file} and ${owner} would both be ${name}: rename one of them or make the names longer (scripts/svelte-scope.js)`);
    owners.set(name, file);
    return name;
  };
}

module.exports = { shortScopes };
