// Run with docker compose exec app node test/sessions.js or Node 24 and local MongoDB.
const assert = require('node:assert/strict');
const {MongoClient, Collection} = require('mongodb');
const bcrypt = require('bcryptjs');
const express = require('express');
const cookieSession = require('cookie-session');
const {randomUUID} = require('node:crypto');

// Use an isolated database and ephemeral HTTP listener, never the configured app DB.
const host = process.env.TEST_MONGO_HOST || '127.0.0.1';
const client = new MongoClient('mongodb://' + host + ':27017', {serverSelectionTimeoutMS:3000});
const db = client.db('session_test_' + randomUUID().replaceAll('-', ''));
const env = process.env;
delete env.MONGO_DB_KEY;
env.RESEND_API_KEY = 'test-only';
const mail = [];
let mailFailure;
// Exercise the SDK's send path, but intercept the transport before any network I/O.
require('resend').Resend.prototype.post = async function(path, payload) {
  assert.equal(path,'/emails');
  mail.push(payload);
  if (mailFailure === 'throw') throw new Error('simulated outage');
  if (mailFailure === 'reject') return {data:null,error:{message:'rejected'}};
  return {data:{id:randomUUID()},error:null};
};
env.SCHLAUGH_DEV = 'true';
env.PORT = '3000';
const origin = 'http://localhost:3000';
env.COOKIE_SESSION_KEY = randomUUID();
const listen = express.application.listen;
let server;
express.application.listen = function() {
  server = listen.call(this, 0, '127.0.0.1');
  return server;
};
const originalDb = MongoClient.prototype.db;
MongoClient.prototype.db = () => db;
const {runDailyMail, scheduleDailyMail} = require('../server');
MongoClient.prototype.db = originalDb;
express.application.listen = listen;

const account = {username:'sessioncheck', password:randomUUID(), email:''};
const day = 86400000;
const realNow = Date.now;
let now = Date.parse('2026-12-20T00:00:00Z');
Date.now = () => now;

const contentHeader = {'X-Schlaugh-Content-Version':require('../public/pool').contentVersion};
async function request(path, cookie = '', data, target = server) {
  const response = await fetch('http://127.0.0.1:' + target.address().port + path, {
    headers: {cookie, origin, ...contentHeader, 'Content-Type':'application/json'},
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

// Load the same scripts as the browser, with an isolated DOM stub per test.
function loadBrowser() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const browser = {crypto, console, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, AbortController,
    Uint8Array, ArrayBuffer, atob, btoa, navigator:{userAgent:'test'}, addEventListener() {},
    document:{getElementById:()=>({}), addEventListener() {}}};
  browser.window = browser.self = browser;
  for (const name of ['openpgp.min','pool','media','main']) {
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/'+name+'.js'),'utf8'),browser);
  }
  return browser;
}

async function testContentVersion(cookie, _id) {
  const root = 'http://127.0.0.1:' + server.address().port;
  const users = db.collection('users');
  const before = await users.findOne({_id});
  const draft = {key:'old-tab',asDraft:true,body:'unsaved writing',title:'',tags:''};
  let warning;
  for (const path of ['/~payload','/getPosts','/getInbox','/~pingPong','/login','/register',
    '/keys','/postPost','/editOldPost','/inbox','/admin/getPost','/admin/getPostCache','/admin/user','/admin/users']) {
    for (const version of [undefined,'obsolete']) {
      const headers = {cookie, origin, 'Content-Type':'application/json'};
      if (version) headers['X-Schlaugh-Content-Version'] = version;
      const response = await fetch(root+path, {headers, ...(path === '/~payload' ? {} :
        {method:'POST',body:JSON.stringify(draft)})});
      assert.equal(response.status,200,path);
      assert.equal(response.headers.get('cache-control'),'no-store');
      const result = await response.json();
      assert.deepEqual(Object.keys(result),['error'],path);
      assert.match(result.error,/copy.*refresh/i);
      warning = result.error;
    }
  }
  assert.deepEqual(await users.findOne({_id}),before);

  // Even a quiet background poll must show the warning and stop polling.
  const browser = loadBrowser();
  let alert, calls = 0;
  browser.uiAlert = message => { alert = message; };
  browser.XMLHttpRequest = class {
    headers = {};
    open() {}
    setRequestHeader(key,value) { this.headers[key] = value; }
    send() {
      assert.equal(++calls,1);
      assert.equal(this.headers['X-Schlaugh-Content-Version'],browser.pool.contentVersion);
      this.readyState = 4;
      this.status = 200;
      this.responseText = JSON.stringify({error:warning});
      this.onreadystatechange();
    }
  };
  browser.pingPong(draft.key);
  assert.equal(alert,warning);
  console.log('Passed stale tab content, draft and polling checks');
}

async function testPrivacyButton() {
  const browser = loadBrowser();
  const post = {date:'2024-08-12',post_id:'sample',private:false};
  const elements = {};
  let indicatorVisible = false;
  let errors = 0;
  browser.document.getElementById = id => elements[id];
  browser.document.createElement = () => ({setAttribute() {}});
  elements['post-sample-private-indicator'] = {classList:{toggle(name,hide) { indicatorVisible = !hide; }}};
  browser.uiAlert = () => errors++;
  const parent = {appendChild(el) { elements[el.id] = el; }};
  const button = browser.createPrivateButton(parent,post);
  const reply = error => ({ok:true,json:async () => ({error})});
  for (const action of ['success','rejected','offline','invalid response','success']) {
    const wasPrivate = post.private;
    const pending = Promise.withResolvers();
    browser.fetch = () => pending.promise;
    const saving = button.onclick();
    assert(button.disabled);
    assert.equal(post.private,wasPrivate);
    assert.equal(indicatorVisible,wasPrivate);
    if (action === 'offline') pending.reject(new Error('offline'));
    else if (action === 'invalid response') pending.resolve({ok:true,json:async () => ({})});
    else pending.resolve(reply(action === 'success' ? false : 'rejected'));
    await saving;
    assert(!button.disabled);
    assert.equal(post.private,action === 'success' ? !wasPrivate : wasPrivate);
    assert.equal(indicatorVisible,post.private);
  }
  assert.equal(errors,3);
  console.log('Passed pending, confirmed and failed privacy button checks');
}

async function testPasswordChange(cookie, _id) {
  const browser = loadBrowser();
  const pgp = browser.openpgp;
  const generate = passphrase => pgp.generateKey({userIds:[{name:'test',email:'test@example.com'}],
    curve:'curve25519', passphrase});
  // OpenPGP 3 checks instanceof Array, so use the bundle's own key arrays.
  const read = text => pgp.key.readArmored(text).keys;
  const encrypt = async (data, keys) => (await pgp.encrypt({data, publicKeys:read(keys.publicKeyArmored)})).data;
  async function decrypt(body, armored, pass) {
    const privateKeys = read(armored);
    assert(await privateKeys[0].decrypt(pass));
    return (await pgp.decrypt({message:pgp.message.readArmored(body), privateKeys})).data;
  }

  // Reproduce the previous password change, including a message re-encrypted
  // under a replacement pair and an older unreadable message left in place.
  const original = await generate('original');
  const oldBody = await encrypt('before rotation', original);
  const current = await generate(account.password);
  const rotated = await encrypt(await decrypt(oldBody, original.privateKeyArmored, 'original'), current);
  const users = db.collection('users');
  await users.updateOne({_id}, {$set:{keyPrivate:current.privateKeyArmored, keyPublic:current.publicKeyArmored,
    'inbox.threads.peer':{thread:[{body:rotated},{body:oldBody}], unread:true}}});
  await assert.rejects(browser.rewrapPrivateKey(current.privateKeyArmored,'wrong','unused'));
  await assert.rejects(browser.rewrapPrivateKey('invalid key',account.password,'unused'));

  let oldPass = account.password;
  let changed;
  for (const newPass of ['another-😞<>"é','final-password']) {
    const start = await request('/changePasswordStart', cookie, {oldPass,newPass});
    assert.deepEqual(Object.keys(start.json).sort(), ['error','key']);
    if (!changed) {
      const body = await encrypt('arrived during change', current);
      await users.updateOne({_id}, {$push:{'inbox.threads.peer.thread':{body}}});
    }
    const before = await users.findOne({_id});
    const newPrivateKey = await browser.rewrapPrivateKey(start.json.key,oldPass,newPass);
    const wrong = await request('/changePasswordFin', cookie, {oldPass:'wrong',newPass,newPrivateKey});
    assert.equal(wrong.json.noMatch,true);
    await assert.rejects(request('/changePasswordFin',cookie,{
      oldPass,newPass,newKeys:{pubKey:'obsolete',privKey:'obsolete'},newThreads:{}
    }), /refresh/);
    assert.deepEqual(await users.findOne({_id}),before);
    changed = await request('/changePasswordFin', cookie, {oldPass,newPass,newPrivateKey});
    // A stale initialization request must preserve the newly protected key.
    await request('/keys', changed.cookie, {pubKey:current.publicKeyArmored,privKey:before.keyPrivate});
    const after = await users.findOne({_id});
    assert.deepEqual(after.inbox,before.inbox);
    assert.equal(after.keyPublic,current.publicKeyArmored);
    assert.equal(after.sessionVersion,(before.sessionVersion ?? 0)+1);
    await assert.rejects(read(after.keyPrivate)[0].decrypt(oldPass));
    const messages = after.inbox.threads.peer.thread;
    assert.equal(await decrypt(messages[0].body,after.keyPrivate,newPass),'before rotation');
    assert.equal(await decrypt(messages[2].body,after.keyPrivate,newPass),'arrived during change');
    await page(cookie,false);
    cookie = changed.cookie;
    oldPass = newPass;
  }
  console.log('Passed legacy inbox, concurrent delivery and repeated key re-protection checks');
  return changed;
}

function checkHeaders(response, referrer = 'strict-origin-when-cross-origin') {
  const headers = response.headers;
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(headers.get('referrer-policy'), referrer);
  assert.equal(headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  assert.equal(headers.get('strict-transport-security'), null); // local HTTP
  assert.equal(headers.get('x-powered-by'), null);
}

async function testHeaders() {
  const root = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/main.js', '/main.css', '/~settings', '/~recovery/invalid']) {
    const response = await fetch(root + path);
    await response.text();
    assert.equal(response.status, 200, path);
    checkHeaders(response, path.startsWith('/~recovery/') ? 'no-referrer' : undefined);
  }
}

async function testPostFormat() {
  const url = 'http://127.0.0.1:' + server.address().port + '/~logout';
  async function check(type, body, expected, source = origin) {
    const headers = type ? {'Content-Type':type} : {};
    if (source !== null) headers.origin = source;
    const response = await fetch(url, {method:'POST', headers, body});
    await response.text();
    assert.equal(response.status, expected);
    checkHeaders(response);
  }
  for (const source of [null, 'null', 'https://www.schlaugh.com', 'http://localhost:3001',
    'http://localhost.example.com:3000', 'https://example.com']) {
    await check('application/json', '{}', 403, source);
  }
  await check('application/json', '{}', 200, 'http://127.0.0.1:3000');
  await check('application/x-www-form-urlencoded', 'a=b', 415);
  await check('text/plain', '{}', 415);
  await check(null, Buffer.from('{}'), 415);
  await check('application/json', '{', 400);
  await check('application/json', '[]', 200);
  const maxBody = JSON.stringify({x:'a'.repeat(256*1024-8)});
  await check('application/json; charset=utf-8', maxBody, 200);
  await check('application/json', maxBody+' ', 413);
  console.log('Passed POST content type and size checks');
}

async function testExport(cookie, _id, other) {
  const users = db.collection('users');
  const original = await users.findOne({_id});
  const today = require('../public/pool').getCurDate;
  const delivered = {inbound:true, date:today(), body:'received'};
  const outgoing = {inbound:false, date:today(-1), body:'scheduled'};
  const pending = {inbound:true, date:today(-1), body:'not delivered'};
  try {
    await users.updateOne({_id}, {$set:{
      keyPrivate:'private', keyPublic:'public', recoveryLinks:[{digest:'secret'}],
      isAdmin:true, messageWatchIDs:['staff'], futureField:true,
      settings:{postsPerPage:12, recovery:{}, futureSetting:true},
      posts:{[today()]:[{body:'my writing'}]}, drafts:[{body:'my draft'}],
      inbox:{list:['friend'], updatedOn:today(), pending:{other:true}, threads:{
        friend:{name:'friend', key:'key', thread:[delivered,pending,outgoing]},
        other:{name:'other', thread:[pending]}
      }}
    }});
    const url = 'http://127.0.0.1:' + server.address().port + '/~getAllMyData';
    const download = cookie => fetch(url, {headers:{cookie}});
    assert.equal((await fetch(url,{method:'HEAD',headers:{cookie}})).status,200);
    const data = await download(cookie);
    assert.equal(data.status,200);
    assert.equal(data.headers.get('cache-control'),'no-store');
    const result = await data.json();
    assert.equal(result.username,account.username);
    assert.equal(result.posts[today()][0].body,'my writing');
    assert.equal(result.drafts[0].body,'my draft');
    assert.deepEqual(result.settings,{postsPerPage:12});
    assert.deepEqual(result.inbox,{list:['friend'],threads:{friend:{name:'friend',thread:[delivered,outgoing]}}});
    for (const field of ['password','email','keyPrivate','keyPublic','sessionVersion','isAdmin',
      'recoveryLinks','messageWatchIDs','futureField','exportDay','exportCount']) assert(!Object.hasOwn(result,field),field);
    assert.deepEqual((await users.findOne({_id})).inbox.threads.friend.thread,[delivered,pending,outgoing]);
    const race = await Promise.all([download(cookie), download(other)]);
    assert.deepEqual(race.map(r => r.status).sort(), [200,429]);
    const denied = race.find(r => r.status === 429);
    assert.equal(denied.headers.get('cache-control'),'no-store');
    assert.ok(Number(denied.headers.get('retry-after')) > 0);
    assert.match(await denied.text(), /woah there! Buddy.*\*third\* export/);
    assert.equal((await race.find(r => r.status === 200).json()).exportCount,undefined);
    assert.equal((await users.findOne({_id})).exportCount,2);
    await users.updateOne({_id}, {$set:{exportDay:today(1)}});
    const next = await download(other);
    assert.equal((await next.json()).username,account.username);
    assert.equal((await users.findOne({_id})).exportCount,1);
    console.log('Passed export allowlist, concurrent quota and turnover checks');
  } finally {
    await users.replaceOne({_id}, original);
  }
}

async function testBounds(cookie, _id) {
  const initial = now;
  const users = db.collection('users');
  const original = await users.findOne({_id});
  const today = require('../public/pool').getCurDate;
  const postList = Array.from({length:25}, (_,i) => ({date:today(30-i),num:0}));
  const posts = Object.fromEntries(postList.map(({date}) => [date,[{post_id:date,body:date,tags:{}}]]));
  try {
    await users.updateOne({_id}, {$set:{posts,postList,isAdmin:true,savedTags:[],following:[_id]}});
    const prefs = {megapixels:0};
    // Force the preference save to land just before the page size write.
    const update = Collection.prototype.updateOne;
    let interleaved = false;
    try {
      Collection.prototype.updateOne = async function(query, change, ...args) {
        if (!interleaved && this.collectionName === 'users' && _id.equals(query._id)) {
          interleaved = true;
          await request('/image-settings',cookie,prefs);
        }
        return update.call(this,query,change,...args);
      };
      await request('/setPostsPerPage',cookie,{number:50});
    } finally {
      Collection.prototype.updateOne = update;
    }
    assert(interleaved);
    await Promise.all([
      request('/toggleSetting',cookie,{setting:'newPostsToTheLeft'}),
      request('/setReminder',cookie,{setting:'notifiedAboutCookie',days:2}),
      request('/saveAppearance',cookie,{colors:{text:'#123456'},preset:'custom'})
    ]);
    const settings = (await users.findOne({_id})).settings;
    assert.equal(settings.colors.text,'#123456');
    assert.equal(settings.notifiedAboutCookie,today(-2));
    assert.equal(settings.newPostsToTheLeft,!original.settings.newPostsToTheLeft);
    assert.deepEqual((await users.findOne({_id})).settings.imagePreferences,prefs);
    assert.equal((await users.findOne({_id})).settings.postsPerPage,23);
    const read = async data => (await request('/getPosts',cookie,data)).json;
    const first = await read({postCode:'TFFT',author:String(_id),page:1,postsPerPage:50});
    assert.equal(first.pages,2);
    assert.equal(first.posts.length,23);
    const date = postList[0].date;
    const feed = () => read({postCode:'FFTF',date});
    assert.equal((await feed()).posts[0].body,date);
    const cache = async () => (await request('/admin/getPostCache',cookie,{})).json;
    assert.equal((await cache())[date][_id].body,date);
    // Two separately loaded documents exceed the cache budget together.
    // Replace the large body after each read so the user stays below Mongo's limit.
    const large = 'x'.repeat(8 * 1024 * 1024);
    for (const item of postList.slice(1,3)) {
      const path = 'posts.'+item.date+'.0.body';
      await users.updateOne({_id}, {$set:{[path]:large}});
      assert.equal((await read({postCode:'FFTF',date:item.date})).posts[0].body.length,large.length);
      await users.updateOne({_id}, {$set:{[path]:item.date}});
    }
    assert.equal((await cache())[date],undefined);
    assert.equal((await feed()).posts[0].body,date);
    assert.equal((await cache())[date][_id].body,date);
    await request('/makePostPrivate',cookie,{postData:{date,post_id:date,private:true}});
    assert.equal((await cache())[date]?.[_id],undefined);
    assert.equal((await feed()).posts.length,0);
    await request('/~postEditorOpen',cookie,{key:'old',isEditorOpen:true});
    now += 121000;
    const fresh = await request('/~pingPong',cookie,{key:'fresh'});
    assert.equal(fresh.json.editorOpenElsewhere,false);
    assert.equal((await request('/admin/getSessions',cookie,{})).json[_id].old,undefined);
    console.log('Passed pagination, eviction, cache invalidation and idle editor checks');
  } finally {
    now = initial;
    await users.replaceOne({_id},original);
  }
}

async function testMessageMedia(cookie, _id) {
  const users = db.collection('users');
  const original = await users.findOne({_id});
  const {insertedId:peer} = await users.insertOne({username:'mediaPeer',keyPublic:'peer'});
  try {
    await users.updateOne({_id}, {$set:{keyPublic:'sender'}});
    const send = text => request('/inbox',cookie,{recipient:String(peer),
      encSenderText:text,encRecText:text,mediaVersion:0,legacyImages:true});
    await send('ciphertext');
    for (const [id,other] of [[_id,peer],[peer,_id]]) {
      const message = (await users.findOne({_id:id})).inbox.threads[other].thread[0];
      assert.equal(message.mediaVersion,1);
      assert.equal(message.legacyImages,undefined);
      await users.updateOne({_id:id},{$unset:{['inbox.threads.'+other+'.thread.0.mediaVersion']:''}});
    }
    await send('edited');
    for (const [id,other] of [[_id,peer],[peer,_id]]) {
      const messages = (await users.findOne({_id:id})).inbox.threads[other].thread;
      assert.equal(messages.length,1);
      assert.equal(messages[0].body,'edited');
      assert.equal(messages[0].mediaVersion,1);
    }
    const cancel = () => request('/inbox',cookie,{recipient:String(peer),
      remove:true,encSenderText:'',encRecText:''});
    await cancel();
    await cancel();
    const bodies = async (id,other) =>
      (await users.findOne({_id:id})).inbox.threads[other].thread.map(m=>m.body);
    await users.updateOne({_id:peer},{$set:{keyPublic:'replacement'}});
    assert.equal((await send('stale')).json.reKey,'replacement');
    assert.deepEqual(await bodies(_id,peer),[]);
    assert.deepEqual(await bodies(peer,_id),[]);
    assert.equal((await send('retry')).json.reKey,false);
    assert.deepEqual(await bodies(_id,peer),['retry']);
    assert.deepEqual(await bodies(peer,_id),['retry']);
  } finally {
    await users.replaceOne({_id},original);
    await users.deleteOne({_id:peer});
  }
}

async function testPostPrivacy(cookie, _id) {
  const pool = require('../public/pool');
  const today = pool.getCurDate;
  const users = db.collection('users');
  const author = String(_id);
  const dates = [today(4),today(3),today(2),today(1)];
  const posts = {};
  for (const [i,date] of dates.entries()) {
    posts[date] = [{post_id:'post'+i, body:'original', tags:{}, private:i%2 === 0}];
  }
  await users.updateOne({_id}, {$set:{posts, postList:dates.map(date => ({date,num:0}))}});
  const toggle = (i,flag) => request('/makePostPrivate', cookie, {
    postData:{date:dates[i],post_id:'post'+i,private:flag}
  });
  const read = async (date,viewer) => (await request('/getPosts',viewer,{postCode:'TFTF',author,date,needAuthorInfo:true})).json;
  try {
    const image = '<img src="https://example.invalid/map">';
    const original = {width:400,height:200};
    const large = {width:10000,height:5000};
    const report = async (post_id, imageRevision, previous, size) => {
      const result = await fetch('http://127.0.0.1:'+server.address().port+'/image-discrepancy', {
        method:'POST', headers:{cookie,origin,'Content-Type':'application/json'},
        body:JSON.stringify({post_id,index:0,imageRevision,previous,...size})
      });
      assert.equal(result.status,204);
    };
    for (const i of [0,1]) {
      const date = dates[i], post_id = 'post'+i;
      await db.collection('posts').insertOne({_id:post_id,date,authorID:_id});
      const imageRevision = 'a'.repeat(32);
      await users.updateOne({_id}, {$set:{['posts.'+date+'.0']:{...posts[date][0],
        body:image,imageRevision,imageSizes:[original]}}});
      await report(post_id,imageRevision,original,large);
      const post = (await read(date,cookie)).posts[0];
      assert.equal(post.body,image);
      assert.deepEqual(post.imageSizes,[i === 0 ? original : large]);
      if (i === 1) {
        await report(post_id,imageRevision,original,original);
        assert.deepEqual((await read(date,'')).posts[0].imageSizes,[large]);
        await report(post_id,imageRevision,large,original);
        assert.deepEqual((await read(date,'')).posts[0].imageSizes,[original]);
        assert.equal((await users.findOne({_id})).posts[date][0].body,image);
      }
    }
    const legacy = (await read(dates[3],'')).posts[0];
    assert.equal(legacy.legacyImages,true);
    await db.collection('posts').insertOne({_id:'post3',date:dates[3],authorID:_id});
    await report('post3',legacy.imageRevision,null,original);
    assert.deepEqual((await read(dates[3],'')).posts[0].imageSizes,[original]);
    for (const [i,date] of dates.entries()) {
      await request('/editOldPost',cookie,{date,post_id:'post'+i,text:'edited '+i,title:'new',tags:'',url:''});
    }
    const bio = (await request('/editOldPost',cookie,{date:'bio',post_id:'bio',text:image,legacyImages:true})).json;
    await toggle(2,false);
    await toggle(3,true);
    // Simulate tomorrow, including an old queued edit with an obsolete visibility flag.
    await users.updateOne({_id}, {$set:{['pendingUpdates.updates.'+dates[0]+'.0.private']:false}});
    pool.getCurDate = (days=0) => today(days-1);
    assert.equal((await read(dates[0],'')).four04,true);
    const published = (await read(dates[1],'')).authorInfo.bio;
    assert.deepEqual(published,{body:image,imageSizes:[],imageRevision:bio.imageRevision});
    for (const [i,date] of dates.entries()) {
      const hidden = i === 0 || i === 3;
      const own = (await read(date,cookie)).posts[0];
      assert.equal(own.body,'edited '+i);
      assert.equal(own.legacyImages,undefined);
      assert.deepEqual(own.imageSizes,[]);
      assert.equal(own.imageRevision.length,32);
      assert.equal(own.private,hidden);
      const guest = await read(date,'');
      if (hidden) assert.equal(guest.posts,undefined);
      else assert.equal(guest.posts[0].body,own.body);
    }
    await request('/editOldPost',cookie,{date:dates[1],post_id:'post1',text:'bulk edit',title:'',tags:'',url:''});
    await request('/makeAllPostsPrivate',cookie,{});
    pool.getCurDate = (days=0) => today(days-2);
    assert.equal((await read(dates[1],'')).four04,true);
    assert.equal((await read(dates[1],cookie)).posts[0].body,'bulk edit');
    await request('/makeAllPostsPrivate',cookie,{makePublic:true});
    assert.equal((await read(dates[1],'')).posts[0].body,'bulk edit');
  } finally {
    pool.getCurDate = today;
  }
  console.log('Passed scheduled edit, individual and bulk privacy checks');
}

async function testConcurrentPrivacy(cookie, other, _id) {
  const today = require('../public/pool').getCurDate;
  const date = today(4);
  const tomorrow = today(-1);
  const users = db.collection('users');
  const updateOne = Collection.prototype.updateOne;
  const draftData = {key:'test',asDraft:true,title:'',tags:''};
  const text = '<img src="https://example.invalid/slow">';
  const opaque = 'draft <img src="/pic" class="invalid">';
  const direct = await request('/postPost',cookie,{...draftData,body:opaque,
    imageRevision:'legacy',legacyImages:true});
  assert.equal(direct.json.body,opaque);
  assert.equal(direct.json.legacyImages,undefined);
  assert.equal(direct.json.imageRevision.length,32);
  assert.deepEqual(direct.json.imageSizes,[]);
  for (const field of ['body','title','tags','url']) {
    await assert.rejects(request('/postPost',cookie,{...draftData,body:text,[field]:{}}),/malformed request/);
  }
  const draft = await request('/postPost', cookie, {...draftData,body:text,
    imageSizes:[{width:10000,height:5000,other:'ignored'}]});
  assert.equal(draft.json.body,text);
  assert.deepEqual(draft.json.imageSizes,[{width:10000,height:5000}]);
  for (const preview of ['draft','scheduled','edit','bio']) {
    const imageSizes = [{width:'invalid',height:2}];
    const bio = preview === 'bio';
    const save = () => preview === 'edit' || bio
      ? request('/editOldPost',cookie,{date:bio?'bio':date,post_id:bio?'bio':'post0',text,title:'',tags:'',url:'',imageSizes})
      : request('/postPost',cookie,{...draftData,body:text,asDraft:preview==='draft',imageSizes});
    const previous = (await save()).json;
    const current = (await save()).json;
    assert.equal(current.body,text);
    assert.deepEqual(current.imageSizes,[null]);
    assert.notEqual(current.imageRevision,previous.imageRevision);
    for (const imageRevision of [previous.imageRevision,current.imageRevision]) {
      const result = await fetch('http://127.0.0.1:'+server.address().port+'/image-discrepancy', {
        method:'POST', headers:{cookie,origin,'Content-Type':'application/json'},
        body:JSON.stringify({preview,date:current.date,index:0,width:200,height:100,imageRevision})
      });
      assert.equal(result.status,204);
      const user = await users.findOne({_id});
      const saved = bio ? user.pendingUpdates.updates.bio : preview === 'edit' ? user.pendingUpdates.updates[date][0]
        : preview === 'draft' ? user.drafts[0] : user.posts[tomorrow][0];
      assert.equal(saved.body,text);
      assert.deepEqual(saved.imageSizes,[imageRevision === current.imageRevision ? {width:200,height:100} : null]);
    }
  }
  await request('/editOldPost',cookie,{date:'bio',post_id:'bio',text:''});
  await request('/editOldPost',cookie,{date,post_id:'post0',text:''});
  const post = {key:'test',body:'new text',title:'title',tags:'',url:'scheduled'};
  let flag = false;
  async function save(data, path = '/postPost') {
    flag = !flag;
    let injected = false;
    try {
      Collection.prototype.updateOne = async function(query, ...args) {
        if (!injected && this.collectionName === 'users' && _id.equals(query._id)) {
          injected = true;
          await request('/makePostPrivate',other,{postData:{date,post_id:'post0',private:flag}});
        }
        return updateOne.call(this,query,...args);
      };
      await request(path,cookie,data);
    } finally {
      Collection.prototype.updateOne = updateOne;
    }
    assert(injected);
    const user = await users.findOne({_id});
    assert.equal(user.posts[date][0].private,flag);
    return user;
  }
  assert.equal((await save({...post,asDraft:true})).drafts[0].body,post.body);
  let user = await save(post);
  assert.equal(user.drafts.length,0);
  assert.equal(user.postListPending[0].date,tomorrow);
  assert.equal(user.customURLs.scheduled.date,tomorrow);
  const post_id = user.posts[tomorrow][0].post_id;
  await request('/makePostPrivate',other,{postData:{date:tomorrow,post_id,private:true}});
  user = await save({...post,body:'revised',url:'renamed'});
  assert.equal(user.posts[tomorrow][0].private,true);
  assert.equal(user.posts[tomorrow][0].body,'revised');
  assert.equal(user.customURLs.scheduled,undefined);
  assert.equal(user.customURLs.renamed.date,tomorrow);
  user = await save({...post,asDraft:true});
  assert.equal(user.posts[tomorrow],undefined);
  assert.equal(user.drafts[0].body,post.body);
  assert.equal(user.postListPending.length,0);
  assert.equal(user.customURLs.renamed,undefined);
  assert.equal((await save({...post,remove:true})).drafts.length,0);
  user = await save({date:today(3),post_id:'post1'},'/deleteOldPost');
  assert.equal(user.posts[today(3)],undefined);
  assert(!user.postList.some(p => p.date === today(3)));
  assert.equal((await save({date:'bio',post_id:'bio'},'/deleteOldPost')).bio,'');
  console.log('Passed concurrent privacy checks for drafts, scheduling and deletion');
}

async function testEmail(cookie, _id) {
  const users = db.collection('users');
  const email = 'test@example.com';
  await users.updateOne({_id}, {$set:{email:bcrypt.hashSync(email,4)}});
  const reset = () => request('/passResetRequest','',{username:account.username,email});
  const links = async () => (await users.findOne({_id})).recoveryLinks || [];
  for (const failure of ['reject','throw']) {
    mailFailure = failure;
    await assert.rejects(reset(), /could not send recovery email/);
    assert.equal((await links()).length,0);
  }
  mailFailure = null;
  await reset();
  assert.equal((await links()).length,1);

  const pool = require('../public/pool');
  const today = pool.getCurDate;
  const date = today(-3);
  const incoming = {date,inbound:true,body:'encrypted content'};
  const thread = (...messages) => ({unread:true,thread:messages});
  const {insertedId:admin} = await users.insertOne({username:'admin'});
  await db.collection('userUrls').insertOne({_id:'admin',authorID:admin});
  const {insertedIds:ids} = await users.insertMany([
    {username:'staff', inbox:{threads:{a:thread(incoming),b:thread(incoming)}}},
    {username:'other', inbox:{threads:{c:{unread:false,thread:[incoming]}}}},
    {username:'quiet', inbox:{threads:{d:thread({...incoming,date:today()}, {...incoming,inbound:false}, {...incoming,date:today(-4)})}}},
    {username:'empty'},
    {username:'unwatched', inbox:{threads:{e:thread(incoming)}}}
  ]);
  const watch = userID => request('/admin/watchMessages',cookie,{userID});
  const denied = await fetch('http://127.0.0.1:'+server.address().port+'/admin/watchMessages',{
    method:'POST',headers:{cookie,origin,'Content-Type':'application/json'},body:JSON.stringify({userID:ids[0]})
  });
  await denied.text();
  assert.equal((await users.findOne({_id:admin})).messageWatchIDs,undefined);
  await users.updateOne({_id},{$set:{isAdmin:true}});
  const records = (await request('/admin/resetCodes',cookie,{})).json;
  assert(records.length);
  assert(records.every(r => r.expiresAt && !r.digest && !r.recoveryLinks));
  assert.match((await request('/admin',cookie)).text,/watch-message-id/);
  await assert.rejects(watch('bad'),/Invalid user ID/);
  await assert.rejects(watch('000000000000000000000000'),/User not found/);
  for (const i of [0,1,2,3]) assert.equal((await watch(ids[i])).json.added,true);
  assert.equal((await watch(ids[0])).json.added,false);
  assert.equal((await users.findOne({_id:admin})).messageWatchIDs.length,4);
  const summaries = () => mail.filter(m => m.subject.startsWith('New schlaugh messages'));
  // Check startup and the two-minute grace period after the schlaupdate.
  const originalTimeout = global.setTimeout;
  const originalNow = Date.now;
  const timers = [];
  try {
    global.setTimeout = (fn, delay, ...args) => {
      if (fn !== scheduleDailyMail) return originalTimeout(fn, delay, ...args);
      timers.push(delay);
      return {unref() {}};
    };
    pool.getCurDate = () => '2026-01-01';
    Date.now = () => Date.parse('2026-01-02T08:59:59Z');
    await scheduleDailyMail();
    pool.getCurDate = () => '2026-01-02';
    Date.now = () => Date.parse('2026-01-02T09:01:00Z');
    await scheduleDailyMail();
    assert.equal((await users.findOne({_id:admin})).mailDay,'2026-01-01');
    Date.now = () => Date.parse('2026-01-02T09:02:00Z');
    await scheduleDailyMail();
    assert.equal((await users.findOne({_id:admin})).mailDay,'2026-01-02');
    assert.deepEqual(timers,[121000,60000,day]);
  } finally {
    global.setTimeout = originalTimeout;
    Date.now = originalNow;
    pool.getCurDate = today;
  }
  assert.equal(summaries().length,0);
  await Promise.all([runDailyMail(date),runDailyMail(date),runDailyMail(date)]);
  await runDailyMail(date);
  assert.equal(summaries().length,1);
  const [summary] = summaries();
  assert.equal(summary.to,'staff@schlaugh.com');
  assert.equal(summary.text,'New messages arrived for these accounts:\n\nother\nstaff');
  assert.equal(summary.html,undefined);

  // Only the previously quiet account has an incoming message the next day.
  mailFailure = 'reject';
  try {
    await runDailyMail(today(-4));
    await runDailyMail(today(-4));
    assert.equal(summaries().length,2);
    assert.equal(summaries()[1].text,'New messages arrived for these accounts:\n\nquiet');
  } finally {
    mailFailure = null;
  }
  const before = mail.length;
  await runDailyMail('2099-01-06');
  await runDailyMail('2099-01-07');
  await runDailyMail('2099-01-07');
  assert.deepEqual(mail.slice(before).map(m => m.subject),['day 7']);
  console.log('Passed Resend failures, recovery, admin watch list and daily message summary checks');
}

async function run() {
  await client.connect();
  await testPostFormat();
  await testHeaders();
  await testPrivacyButton();
  await page('', false);
  const validate = require('../public/pool').passwordValidate;
  assert.match(validate('abcdef😞'), /at least 8/);
  assert.match(validate('Password123'), /I'VE HEARD THAT ONE BEFORE/);
  assert.equal(validate('a<>é "😞!'), false);
  assert.equal(validate('😞'.repeat(18)), false);
  assert.ok(validate('😞'.repeat(18)+'x'));
  await assert.rejects(request('/register', '', {...account,password:'123'}), /at least 8/);
  const first = (await request('/register', '', account)).cookie;
  await page(first, true);
  // Simulate an account created before the minimum length was introduced.
  const accounts = db.collection('users');
  const existing = await accounts.findOne({username:account.username});
  await accounts.updateOne({_id:existing._id}, {$set:{password:await bcrypt.hash('123', 10)}});
  await page((await request('/login', '', {...account,password:'123'})).cookie, true);
  await accounts.updateOne({_id:existing._id}, {$set:{password:existing.password}});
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
  await testContentVersion(first,user._id);
  await testMessageMedia(first,user._id);
  await testPostPrivacy(first,user._id);
  await testConcurrentPrivacy(first,otherLogin,user._id);
  await testExport(first, user._id, otherLogin);
  await testBounds(first, user._id);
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
  const email = 'recovery@example.com';
  const users = db.collection('users');
  await users.updateOne({_id:user._id},{$set:{email:bcrypt.hashSync(email,4)}});
  const issue = async () => {
    const count = mail.length;
    await request('/passResetRequest','',{username:account.username,email});
    assert.equal(mail.length,count+1);
    return mail.at(-1).html.match(/~recovery\/([a-f0-9]{64})/)[1];
  };
  const verify = (code,username=account.username,password) => request('/resetNameCheck','',{code,username,password});
  const invalid = code => assert.rejects(verify(code),/invalid or expired/);
  const oldLink = await issue();
  assert((await verify(oldLink)).json.verify);
  const sent = mail.length;
  await request('/passResetRequest','',{username:account.username,email});
  assert.equal(mail.length,sent);
  const changed = await testPasswordChange(first, user._id);
  await invalid(oldLink);
  await page(first, false);
  await page(otherLogin, false);
  await page(legacy, false);
  await page(changed.cookie, true);
  account.password = 'final-password';
  const other = (await request('/login', '', account)).cookie;
  await page(other, true);
  function poll(cookie, key) {
    return fetch('http://127.0.0.1:' + server.address().port + '/~pingPong', {
      method:'POST', headers:{cookie, origin, ...contentHeader, 'Content-Type':'application/json'}, signal:AbortSignal.timeout(5000),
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
  const username = account.username;
  const legacyCode = randomUUID();
  await db.collection('resetCodes').insertOne({_id:legacyCode,username:bcrypt.hashSync(username,4),creationTime:new Date()});
  await invalid(legacyCode);
  now += 600001;
  const expiring = await issue();
  const pageFor = async code => (await request('/~recovery/'+code)).text;
  now += 3599999;
  assert((await pageFor(expiring)).includes(expiring));
  assert((await verify(expiring)).json.verify);
  now++;
  assert((await pageFor(expiring)).includes('"code":false'));
  await invalid(expiring);
  await assert.rejects(verify(expiring,username,'expired'),/invalid or expired/);
  const limited = await issue();
  const attempts = await Promise.all(Array.from({length:5},()=>verify(limited,'wrong')));
  assert.deepEqual(attempts.map(r=>r.json.attempt).sort(),[1,2,3,4,5]);
  await invalid(limited);
  now += 600001;
  const oldEmailLink = await issue();
  const changeEmail = address => request('/changeEmail',beforeReset,{email:address,password:account.password});
  assert.equal((await changeEmail('updated@example.com')).json.email,'updated@example.com');
  await invalid(oldEmailLink);
  await changeEmail(email);
  now += 600001;
  const firstLink = await issue();
  const ref = {_id:user._id};
  await users.updateOne(ref,{$set:{username:'renamed'}});
  assert.equal((await verify(firstLink)).json.attempt,1);
  assert((await verify(firstLink,'renamed')).json.verify);
  await users.updateOne(ref,{$set:{username}});
  now += 600001;
  const secondLink = await issue();
  assert((await verify(firstLink)).json.verify && (await verify(secondLink)).json.verify);
  const version = (await users.findOne(ref)).sessionVersion;
  const passwords = [randomUUID(),randomUUID(),randomUUID()];
  const results = await Promise.allSettled([firstLink,firstLink,secondLink].map((code,i)=>verify(code,username,passwords[i])));
  const winners = results.filter(r => r.status === 'fulfilled' && r.value.json.victory);
  assert.equal(winners.length,1);
  for (const result of results) if (result.status === 'rejected') assert.match(result.reason.message,/invalid or expired/);
  account.password = passwords[results.indexOf(winners[0])];
  const recovered = await users.findOne(ref);
  assert.equal(recovered.sessionVersion,version+1);
  assert.equal(recovered.recoveryLinks,undefined);
  await invalid(firstLink);
  await invalid(secondLink);
  now += 600001;
  console.log('Passed recovery expiry, attempt limits, account binding and simultaneous resets');
  await page(beforeReset, false);
  const afterReset = (await request('/login', '', account)).cookie;
  await page(afterReset, true);
  await testEmail(afterReset,user._id);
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
