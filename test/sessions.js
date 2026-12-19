// Run with Node 24 from the repo root with the local Docker MongoDB running:
// node test/sessions.js
const assert = require('node:assert/strict');
const {MongoClient, Collection} = require('mongodb');
const bcrypt = require('bcryptjs');
const express = require('express');
const cookieSession = require('cookie-session');
const {randomUUID} = require('node:crypto');

// Use an isolated database and ephemeral HTTP listener, never the configured app DB.
const client = new MongoClient('mongodb://127.0.0.1:27017', {serverSelectionTimeoutMS:3000});
const db = client.db('session_test_' + randomUUID().replaceAll('-', ''));
const env = process.env;
delete env.MONGO_DB_KEY;
delete env.RESEND_API_KEY;
env.SCHLAUGH_DEV = 'true';
env.COOKIE_SESSION_KEY = randomUUID();
const listen = express.application.listen;
let server;
express.application.listen = function() {
  server = listen.call(this, 0, '127.0.0.1');
  return server;
};
const originalDb = MongoClient.prototype.db;
MongoClient.prototype.db = () => db;
require('../server');
MongoClient.prototype.db = originalDb;
express.application.listen = listen;

const account = {username:'sessioncheck', password:randomUUID(), email:''};
const day = 86400000;
const realNow = Date.now;
let now = Date.parse('2026-12-20T00:00:00Z');
Date.now = () => now;

async function request(path, cookie = '', data, target = server) {
  const response = await fetch('http://127.0.0.1:' + target.address().port + path, {
    headers: {cookie, 'Content-Type':'application/json'},
    method: data ? 'POST' : 'GET', body:JSON.stringify(data), signal:AbortSignal.timeout(5000)
  });
  const cookies = response.headers.getSetCookie();
  const text = await response.text();
  assert.equal(response.status, 200, text.slice(0,120));
  const json = data && JSON.parse(text);
  if (json) assert(!json.error, json.error);
  return {text, json, cookie:cookies.map(c => c.split(';')[0]).join('; '), cookies};
}

async function page(cookie, expected) {
  const result = await request('/~settings', cookie);
  assert(result.text.includes('"user":' + expected), result.text.slice(-240));
  if (expected) assert(result.text.includes('onclick="signOutEverywhere()"'));
  if (!expected && cookie) assert.match(result.cookies[0], /1970/);
  return result.cookie;
}

async function run() {
  await client.connect();
  // Avoid concurrent first-use creation of the unrelated daily stats record.
  await db.collection('dbStats').insertOne({_id:require('../public/pool').getCurDate()});
  await page('', false);
  const first = (await request('/register', '', account)).cookie;
  await page(first, true);
  const second = (await request('/login', '', account)).cookie;
  const singleLogout = await request('/~logout', second, {});
  assert.match(singleLogout.cookies[0], /1970/);
  await page(first, true);
  const otherLogin = (await request('/login', '', account)).cookie;
  const findOne = Collection.prototype.findOne;
  try {
    Collection.prototype.findOne = function(...args) {
      if (this.collectionName === 'users') return Promise.reject(new Error('simulated outage'));
      return findOne.apply(this,args);
    };
    const ping = await request('/~pingPong', first, {key:'offline'});
    assert.equal(ping.json.editorOpenElsewhere, false);
    assert.equal(ping.cookie, '');
    const outage = await fetch('http://127.0.0.1:' + server.address().port + '/~settings', {headers:{cookie:first}});
    assert.equal(outage.status, 503);
    assert.equal(outage.headers.has('set-cookie'), false);
  } finally {
    Collection.prototype.findOne = findOne;
  }
  const user = await db.collection('users').findOne({username:account.username});
  const helper = express();
  helper.use(cookieSession({keys:[env.COOKIE_SESSION_KEY], name:'session'}));
  helper.get('/', (req,res) => { req.session.user = {_id:user._id}; res.end(); });
  const legacyServer = helper.listen(0, '127.0.0.1');
  await new Promise(resolve => legacyServer.once('listening', resolve));
  const legacy = (await request('/', '', undefined, legacyServer)).cookie;
  legacyServer.close();
  const migrated = await page(legacy, true);
  assert(migrated);
  const initial = now;
  now += 29*day;
  await page(migrated, true);
  const renewed = await page(first, true);
  assert(renewed);
  const ping = await request('/~pingPong', first, {key:'check', editorOpenElsewhere:true});
  assert.equal(ping.cookie, '');
  now += day;
  await page(first, false);
  await page(legacy, false);
  let rolling = await page(renewed, true);
  for (let age=50; age<365; age+=20) {
    now = initial + age*day;
    rolling = await page(rolling, true);
  }
  now = initial + 365*day;
  await page(rolling, false);
  now = initial + 1000;
  console.log('Passed idle, rolling, absolute, background polling and legacy migration checks');
  const changed = await request('/changePasswordFin', first, {
    oldPass:account.password, newPass:'another-password', newThreads:{},
    newKeys:{pubKey:'test',privKey:'test'}
  });
  await page(first, false);
  await page(otherLogin, false);
  await page(legacy, false);
  await page(changed.cookie, true);
  account.password = 'another-password';
  const other = (await request('/login', '', account)).cookie;
  await page(other, true);
  function poll(cookie, key) {
    return fetch('http://127.0.0.1:' + server.address().port + '/~pingPong', {
      method:'POST', headers:{cookie, 'Content-Type':'application/json'}, signal:AbortSignal.timeout(5000),
      body:JSON.stringify({key,editorOpenElsewhere:false})
    }).then(r => r.json());
  }
  const waiting = poll(other, 'waiting');
  await new Promise(resolve => setTimeout(resolve, 100));
  await request('/~logoutAll', changed.cookie, {});
  await page(other, false);
  await page(changed.cookie, false);
  const beforeReset = (await request('/login', '', account)).cookie;
  await page(beforeReset, true);
  const valid = poll(beforeReset, 'valid');
  const revoked = poll(other, 'revoked');
  await new Promise(resolve => setTimeout(resolve, 100));
  const draft = {body:'unpublished text', title:'', tags:'', asDraft:true, key:'sender'};
  await request('/postPost', beforeReset, draft);
  assert.equal((await valid).post.body, draft.body);
  for (const reply of await Promise.all([waiting, revoked])) {
    assert.match(reply.error, /signed out/);
    assert.equal(reply.post, undefined);
  }
  const offline = poll(beforeReset, 'delivery-outage');
  await new Promise(resolve => setTimeout(resolve, 100));
  let versionChecks = 0;
  try {
    Collection.prototype.findOne = function(query, options) {
      // Allow the submitter's authorization check, then fail the delivery check.
      if (this.collectionName === 'users' && options?.projection?.sessionVersion && ++versionChecks === 2) {
        return Promise.reject(new Error('simulated delivery outage'));
      }
      return findOne.apply(this, arguments);
    };
    await request('/postPost', beforeReset, draft);
    const reply = await offline;
    assert.match(reply.error, /Unable to sync/);
    assert.equal(reply.post, undefined);
  } finally {
    Collection.prototype.findOne = findOne;
  }
  console.log('Passed database-free polling and mixed-session draft delivery checks');
  const code = randomUUID();
  await db.collection('resetCodes').insertOne({_id:code, username:bcrypt.hashSync(account.username,4),creationTime:new Date()});
  account.password = randomUUID();
  const reset = await request('/resetNameCheck', '', {code,username:account.username,password:account.password});
  assert(reset.json.victory);
  await page(beforeReset, false);
  const afterReset = (await request('/login', '', account)).cookie;
  await page(afterReset, true);
  await db.collection('users').deleteOne({_id:user._id});
  await page(afterReset, false);
  console.log('Passed password change, all-device logout and recovery checks');
}

run().catch(err => {console.error(err); process.exitCode = 1;}).finally(async () => {
  Date.now = realNow;
  server.close();
  await db.dropDatabase();
  await client.close();
  process.exit(process.exitCode || 0);
});
