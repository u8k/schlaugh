var express = require('express');
var path = require('path');
var bodyParser = require('body-parser');
var session = require('cookie-session');
var bcrypt = require('bcryptjs');
var MongoClient = require('mongodb').MongoClient;
var ObjectId = require('mongodb').ObjectId;
var enforce = require('express-sslify');
var RSS = require('rss');
var pool = require('./public/pool.js');
var schlaunquer = require('./public/schlaunquer.js');
var BSON = require('mongodb').BSON;
const {randomBytes, createHash} = require('node:crypto');

// dev has to be opted INTO explicitly. if this is ever read the wrong way round,
// or an env var goes missing, the app must land in production mode, not dev
var devMode = process.env.SCHLAUGH_DEV === 'true';

if (devMode) {
  if (process.env.MONGO_DB_KEY) {
    console.error('FATAL: SCHLAUGH_DEV is set alongside MONGO_DB_KEY, refusing to run dev mode against a production database');
    process.exit(1);
  }
  console.log('*** DEV MODE: cookies not secure, https not enforced ***');
} else {
  var requiredEnv = ['MONGO_DB_KEY', 'COOKIE_SESSION_KEY', 'RESEND_API_KEY'];
  var missingEnv = requiredEnv.filter(function (name) {return !process.env[name];});
  if (missingEnv.length) {
    console.error('FATAL: refusing to start, missing env vars: '+missingEnv.join(', '));
    console.error('(set SCHLAUGH_DEV=true if this is meant to be a local dev run)');
    process.exit(1);
  }
}

//connect mongoDB
var dbURI = process.env.MONGO_DB_KEY || 'mongodb://mongo:27017/schlaugh';
var certPath = path.join(__dirname, './mongodb-cert.crt');
if (process.env.MONGO_DB_KEY) {
  dbURI += `&tlsCAFile=${certPath}`;
}
var db = new MongoClient(dbURI).db("thomas");

// Init App
var app = express();

// Load View Engine
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// heroku terminates TLS at its router, so the dyno itself only ever sees plain
// http. without this, req.protocol is never "https", and a secure cookie is then
// silently NOT SET AT ALL: no error, no log, users just never stay logged in
app.set('trust proxy', 1);

// Cover static assets and early error responses as well as rendered pages.
app.disable('x-powered-by');
app.use(function (req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
  if (!devMode && req.secure) {
    res.set('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});
if (!devMode) {
  app.use(enforce.HTTPS({trustProtoHeader:true}));
}

// Trust configured browser origins, never a request's Host or forwarded headers.
const postOrigins = new Set(devMode
  ? ['http://localhost:' + (process.env.PORT || 3000), 'http://127.0.0.1:' + (process.env.PORT || 3000)]
  : ['https://www.schlaugh.com', 'https://schlaugh.com']);

// All POSTs use JSON, including requests with an empty object.
app.use(function (req, res, next) {
  if (req.method !== 'POST') return next();
  if (!postOrigins.has(req.get('Origin'))) return res.status(403).end();
  if (!req.is('application/json')) {
    return res.status(415).json({error:'Expected application/json.'});
  }
  next();
});
app.use(bodyParser.json({limit:'256kb'}));
app.use(function (err, req, res, next) {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({error:'Request exceeds 256 KiB.'});
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({error:'Invalid JSON.'});
  }
  next(err);
});

// Old tabs relied on the server to screen markup. Keep them out of content
// responses, including login payloads, save echoes and long-poll deliveries.
// This is a compatibility check only. Clients can set any header they like.
function requireContentVersion(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (req.get('X-Schlaugh-Content-Version') === pool.contentVersion) return next();
  // The previous ajaxCall displays a JSON error on HTTP 200 and skips its
  // callback. A transport error would silently retry the background poll.
  return res.json({error:'copy any unsaved writing before refreshing.'});
}
app.get('/~payload', requireContentVersion);
app.post([
  '/getPosts', '/getInbox', '/~pingPong', '/login', '/register', '/keys',
  '/postPost', '/editOldPost', '/inbox',
  '/admin/getPost', '/admin/getPostCache', '/admin/user', '/admin/users'
], requireContentVersion);

// Set Public Folder
app.use(express.static(path.join(__dirname, 'public')));

var sessionKey = ['SECRETSECRETIVEGOTTASECRET'];
if (process.env.COOKIE_SESSION_KEY) {
  sessionKey = [process.env.COOKIE_SESSION_KEY];
}
var dayMs = 86400000;
var idleLimit = 30 * dayMs;
var lifetime = 365 * dayMs;
// Old signed cookies had no timestamps. Never let replay restart this grace period.
var legacyDeadline = Date.parse('2027-01-18T00:00:00Z');
// Configure cookie-session middleware
app.use(session({
  name: 'session',
  keys: sessionKey,
  maxAge: idleLimit,
  httpOnly: true,
  sameSite: 'lax',
  secure: !devMode,
}))


function startSession(req, id, version = 0) {
  const now = Date.now();
  req.sessionOptions.maxAge = idleLimit;
  delete req.sessionOptions.expires;
  req.session = {user: {_id: id}, version, started: now, lastSeen: now};
}

// Validate before any dynamic route uses the signed identity, including API calls.
app.use(function validateSession(req, res, next) {
  const current = req.session;
  if (!current.user) return next();
  const now = Date.now();
  const legacy = current.started === undefined && current.lastSeen === undefined && current.version === undefined;
  function expire() {
    // Keep an anonymous session object available to downstream handlers.
    req.session = {user:null};
    req.sessionOptions.maxAge = null;
    req.sessionOptions.expires = new Date(1);
    return next();
  }
  if (!ObjectId.isValid(current.user._id)) return expire();
  if (!legacy && (!Number.isSafeInteger(current.started) || !Number.isSafeInteger(current.lastSeen))) return expire();
  const deadline = legacy ? legacyDeadline : Math.min(current.started + lifetime, current.lastSeen + idleLimit);
  if (now >= deadline) return expire();
  // Polls never renew cookies. Check revocation only when delivering a post.
  if (req.method === 'POST' && /^\/~pingPong\/?$/i.test(req.path)) {
    res.locals.poll = {version: legacy ? 0 : current.version, deadline};
    return next();
  }

  db.collection('users').findOne({_id:new ObjectId(current.user._id)}, {projection:{sessionVersion:1}})
    .then(user => {
      if (!user || (user.sessionVersion ?? 0) !== (legacy ? 0 : current.version)) return expire();
      if (legacy) startSession(req, current.user._id);
      else {
        current.lastSeen = now;
        req.sessionOptions.maxAge = Math.min(idleLimit, current.started + lifetime - now);
      }
      next();
    }, () => res.status(503).send('Unable to check your session. Please try again.'));
});

// Change credentials and revoke old cookies in the same atomic database write.
function revokeSessions(req, res, id, changes, callback, oldPasswordHash) {
  const filter = {_id: new ObjectId(id)};
  if (oldPasswordHash !== undefined) filter.password = oldPasswordHash;
  const update = {$inc:{sessionVersion:1}};
  if (changes) update.$set = changes;
  if (changes?.password) update.$unset = {recoveryLinks:1};
  db.collection('users').findOneAndUpdate(filter, update, {
    returnDocument:'after', projection:{sessionVersion:1}
  }).then(user => {
    if (!user) return res.send({error:'Account changed. Please sign in again.'});
    callback(user.sessionVersion);
  }, () => res.send({error:'Unable to update account sessions. Please try again.'}));
}

// Resend email config
var { Resend } = require("resend");
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
async function sendResendEmail(msg) {
  if (!resend) throw new Error('Email is not configured');
  const result = await resend.emails.send(msg);
  if (result?.error || !result?.data?.id) throw new Error('Resend did not accept the email');
}

// sanitization for use in layout.ejs
app.locals.safeJSON = function (data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

//*******//HELPER FUNCTIONS//*******//
var pushNewToPostlist = function (user) {  // pushes New pending posts to postlist
  // needs user.postListPending, postList, and postListUpdatedOn, does not perform it's own save
  var today = pool.getCurDate();
  if (user.postListUpdatedOn !== today) {
    user.postListUpdatedOn = today;
    var plp = user.postListPending;
    while (plp[0] && plp[0].date <= today) {
      user.postList.push({
        date: plp[0].date,
        num: plp[0].num,
      });
      plp.splice(0,1);
    }
    return true;
  } else {
    return false;
  }
}

const userUpdateCache = new Set();
let updateDay;
var checkForUserUpdates = function (req, res, errMsg, userID, callback) {  // pushes edits on OLD posts, BIO, and userPic
  var today = pool.getCurDate();

  if (updateDay !== today) {
    updateDay = today;
    userUpdateCache.clear();
    // Scheduled edits and profile changes can affect old feed entries too.
    postCache.clear();
    cachedBytes = 0;
  }
  const id = String(userID);
  if (userUpdateCache.has(id)) return callback();

  // first cursory DB fetch to see if updates are needed
  var props = ['postListUpdatedOn','pendingUpdates'];
  readUser(req, res, errMsg, userID, {list:props}, function (user) {
    if (!user) {return callback();}
    if (updateDay === today && userUpdateCache.size < 20000) userUpdateCache.add(id);
    var updatesNeedsUpdate = false;
    var postListNeedsUpdate = false;
    // is postListUpdatedOn fresh?
    if (user.postListUpdatedOn !== today) {
      props.push('postListPending', 'postList');
      postListNeedsUpdate = true;
    }
    // check for 'pendingUpdates'
    if (user.pendingUpdates && user.pendingUpdates.updates && user.pendingUpdates.lastUpdatedOn && user.pendingUpdates.lastUpdatedOn !== today) {
      updatesNeedsUpdate = true;
      var updateList = [];
      // so we do need to update something, what exactly? (or maybe we just bump the 'lastUpdatedOn')
      var ref = user.pendingUpdates.updates;
      var alreadyGotPosts = false;
      for (var date in ref) {if (ref.hasOwnProperty(date)) {
        updateList.push(date);
        if (date === "bio" || date === "iconURI") {
          props.push(date);
        } else {
          // if we have even one post, then we need the whole darn posts object
          if (!alreadyGotPosts) {
            props.push('posts');
            alreadyGotPosts = true;
          }
        }
      }}
    }
    if (postListNeedsUpdate || updatesNeedsUpdate) {
      // fetch the props we need for this user
      readUser(req, res, errMsg, userID, {list:props}, function (user) {
        if (postListNeedsUpdate) {pushNewToPostlist(user);}
        if (updatesNeedsUpdate) {
          user.pendingUpdates.lastUpdatedOn = today;
          var ref = user.pendingUpdates.updates;
          const expectedPosts = {};
          //
          var loop = function (i, callback) {
            if (!updateList[i]) {return callback(user);}
            //
            else if (updateList[i] === "bio" || updateList[i] === "iconURI") {
              user[updateList[i]] = ref[updateList[i]];
              delete ref[updateList[i]];
              return loop(i+1, callback);
              //
            } else if (user.posts[updateList[i]] && user.posts[updateList[i]][0].post_id === ref[updateList[i]][0].post_id) {
              // check existing tags
              var badTagArr = [];
              for (var tag in user.posts[updateList[i]][0].tags) {
                if (user.posts[updateList[i]][0].tags.hasOwnProperty(tag)) {
                  if (!ref[updateList[i]][0].tags[tag]) {       // if the old tag is NOT a new tag too
                    badTagArr.push(tag.toLowerCase());
                  }
                }
              }
              deleteTagRefs(req, res, errMsg, badTagArr, updateList[i], user._id, function (resp) {
                // Scheduled edits own the content only. A privacy change can happen
                // even between this read and the write, so never copy a visibility flag.
                const path = 'posts.'+resp.date+'.0.';
                const edit = ref[resp.date][0];
                expectedPosts[path+'post_id'] = edit.post_id;
                for (const field of ['body','imageRevision','imageSizes','tags','title','edited']) {
                  if (Object.hasOwn(edit, field)) user[path+field] = edit[field];
                }
                // URLs are already updated immediately when an edit is saved.
                delete ref[resp.date];
                return loop(i+1, callback);
              });
            } else {  // can't find the thing we're supposed to be editing?
              delete ref[updateList[i]];
              return loop(i+1, callback);
            }
          }
          loop(0, function (user) {
            delete user.posts;
            writeToUser(req, res, errMsg, user, callback, expectedPosts);
          });
        } else {
          writeToUser(req, res, errMsg, user, callback);
        }
      });
    } else {  // no update needed
      return callback();
    }
  });
}

var checkMultiUsersForUpdates = function (req, res, errMsg, idList, callback) {
  var loop = function (i, callback) {
    if (!idList[i]) {return callback();}
    else {
      checkForUserUpdates(req, res, errMsg, idList[i], function () {
        return loop(i+1, callback);
      });
    }
  }
  loop(0, function () {
    callback();
  });
}

var getUserPic = function (user) {
  var userPic;
  if (user) {
    userPic = user.iconURI;
  }
  if (typeof userPic !== 'string') {userPic = "";}
  return userPic;
}

var checkObjForProp = function (obj, prop, value) { //and add the prop if it doesn't exist
  if (obj[prop]) {return false}     //note: returns FALSE to indicate no action taken
  else {
    obj[prop] = value;
    return obj;
  }
}

var checkLastTwoMessages = function (t, tmrw, inbound) {
  //'inbound' = true to indicate we are seeking inbound messages, false = outbound
  if (t && t.length !== undefined) {
    var len = t.length;
    if (t[len-1] && t[len-1].date === tmrw) {
      if (t[len-1].inbound === inbound) {
        return len-1;
      } else if (t[len-2] && t[len-2].date === tmrw && t[len-2].inbound === inbound) {
        return len-2;
      }
    }
  }
  //returns false for nothing found, else returns index of hit
  return false;
}

var checkLastTwoForPending = function (thread, remove, text, tmrw, inbound) {
  // ore either of the last two messages in a thread an extant pending message to overwrite?
  var overwrite = function (i) {
    if (remove) {thread.splice(i, 1);}
    else {thread[i].body = text; thread[i].mediaVersion = 1;}
    return thread;
  }
  var x = checkLastTwoMessages(thread, tmrw, inbound);
  //returns false for nothing found, else returns modified thread
  if (x !== false) {return overwrite(x);}
  else {return false;}
}

var bumpThreadList = function (box) {  //bumps pending threads to top of list
  var today = pool.getCurDate();
  if (box.updatedOn !== today) {
    box.updatedOn = today;
    // for each name stored in 'pending',
    for (var x in box.pending) {
      if (box.pending.hasOwnProperty(x)) {
        // remove extant refference in the List, if there is one
        for (var i = 0; i < box.list.length; i++) {
          if (String(box.list[i]) === String(x)) {
            box.list.splice(i, 1);
            break;
          }
        }
        // push to the top(end) of the stack
        box.list.push(x);
        // set the newly bumped threads to unread
        box.threads[x].unread = true;
      }
    }
    // empty the pending collection
    box.pending = {};
    return box;
  } return false; // false indicates no update needed/performed
}

var removeListRefIfRemovingOnlyMessage = function (box, id, remove, tmrw) {
  if (remove && box.threads[id].thread.length < 2) {
    if (!box.threads[id].thread[0] || box.threads[id].thread[0].date === tmrw) {
      for (var i = box.list.length-1; i > -1 ; i--) {
        if (String(box.list[i]) === String(id)) {
          box.list.splice(i, 1);
          return box.list;
        }
      }
    }
  } return false;
}

var newSessionKey = function (userID) {
  var key = genRandString(5);
  if (sessions && sessions[userID] && sessions[userID][key]) {
    return newSessionKey();
  } else {
    return key;
  }
}

var getPayload = function (req, res, callback) {
  var errMsg = 'unable to acquire payload<br><br>';
  checkForUserUpdates(req, res, errMsg, req.session.user._id, function () {
    var propList = ['posts','username', 'iconURI', 'settings', 'inbox', 'keyPrivate', 'keyPublic', 'following', 'muted', 'pendingUpdates', 'bio', 'bookmarks', 'collapsed', 'savedTags', 'games', 'drafts', 'allowIndexing'];
    readCurrentUser(req, res, errMsg, {list:propList}, function (user) {
      // check if user needs keys
      if (!user.keyPrivate || !user.keyPublic) {return res.send({needKeys:true});}
      if (!user.bookmarks || user.bookmarks.length === undefined) {user.bookmarks = [];}
      if (!user.collapsed || user.collapsed.length === undefined) {user.collapsed = [];}
      if (!user.savedTags || user.savedTags.length === undefined) {user.savedTags = [];}
      var payload = {
        keys: {privKey:user.keyPrivate, pubKey:user.keyPublic },
        username: user.username,
        userID: req.session.user._id,
        settings: user.settings,
        following: user.following,
        bookmarks: user.bookmarks,
        collapsed: user.collapsed,
        savedTags: user.savedTags,
        muted: user.muted,
        games: user.games,
      }
      // session key set
      var sessionKey = newSessionKey(req.session.user._id);
      payload.sessionKey = sessionKey;

      //pending post
      var tmrw = pool.getCurDate(-1);
      if (user.posts[tmrw]) {
        payload.pending = {...user.posts[tmrw][0], ...readContent(user.posts[tmrw][0])};
      } else if (user.drafts && user.drafts[0]) {
        payload.pending = {...user.drafts[0], ...readContent(user.drafts[0])};
        payload.pending.draft = true;
      }
      //
      if (user.allowIndexing !== undefined) {
        payload.settings.allowIndexing = user.allowIndexing;
      }
      //
      if (user.pendingUpdates && user.pendingUpdates.updates) {
        payload.pendingUpdates = {...user.pendingUpdates.updates};
        for (const [date, edit] of Object.entries(payload.pendingUpdates)) {
          if (date === 'bio') payload.pendingUpdates.bio = readContent(edit);
          else if (Array.isArray(edit) && edit[0]) payload.pendingUpdates[date] = [{...edit[0], ...readContent(edit[0])}];
        }
      } else {
        payload.pendingUpdates = {};
      }
      // bio/userPic need to be filled in AFTER we check for updates
      payload.userPic = getUserPic(user);
      payload.bio = readContent(user.bio);

      //inbox
      if (user.inbox) {
        var threads = [];
        var bump = bumpThreadList(user.inbox);
        if (bump) {
          // A concurrent password change may have replaced the private key.
          writeToUser(req, null, errMsg, {_id:user._id, inbox:user.inbox});
        }
        var list = user.inbox.list;
        //reverse thread order so as to send a list ordered newest to oldest
        for (var i = list.length-1; i > -1; i--) {
          if (user.inbox.threads[list[i]] && user.inbox.threads[list[i]].thread && user.inbox.threads[list[i]].thread.length !== undefined) {
            //check the last two messages of each thread, see if they are allowed
            var x = checkLastTwoMessages(user.inbox.threads[list[i]].thread, tmrw, true);
            if (x !== false) {user.inbox.threads[list[i]].thread.splice(x, 1);}
            // add in the authorID for the FE
            user.inbox.threads[list[i]]._id = list[i];
            // all threads are locked until unlocked on the FE
            user.inbox.threads[list[i]].locked = true;
            threads.push(user.inbox.threads[list[i]]);
          }
        }
        payload.threads = threads;
        return callback(payload);
      } else {
        payload.threads = [];
        return callback(payload);
      }
    });
  });
}

var getSettings = function (req, res, callback) {
  if (!req.session.user) {return callback({user:false, settings:null});}
  var errMsg = "unable to access user settings<br><br>";
  readUser(req, res, errMsg, req.session.user._id, {list:['settings']}, function (user) {
    // A valid session can outlive its account. Database errors bypass this callback.
    if (user === null) {
      req.session = null;
      return callback({user:false, settings:null});
    }
    var settings = {};
    settings.colors = user.settings.colors;
    settings.font = user.settings.font;
    return callback({user:true, settings:settings});
  });
}

var genRandString = function (length) {
  var bank = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  // discard bytes >= 208, else "% 52" would favor the first 48 letters
  var max = 256 - (256 % bank.length);
  var output = "";
  while (output.length < length) {
    var bytes = randomBytes(length);
    for (var i = 0; i < bytes.length && output.length < length; i++) {
      if (bytes[i] < max) {output += bank[bytes[i] % bank.length];}
    }
  }
  return output;
}

var genID = function (req, res, errMsg, clctn, length, callback) {
  var output = genRandString(length);
  dbReadOneByID(req, res, errMsg, clctn, output, getProjection(['_id']), function (record) {
    if (record) {return genID(req, res, errMsg, clctn, length, callback);} // collision! try again
    else {return callback(output)}
  });
}

const staffMail = {to:'staff@schlaugh.com', from:'noreply@schlaugh.com'};

async function getAdminAccount() {
  const ref = await db.collection('userUrls').findOne({_id:'admin'});
  if (!ref) return null;
  return db.collection('users').findOne({_id:getObjId(ref.authorID)}, {projection:{messageWatchIDs:1}});
}

async function notifyNewMessages(date) {
  const admin = await getAdminAccount();
  if (!admin?.messageWatchIDs?.length) return;
  // Pending and unread flags change on login. Match the actual delivery day
  // instead, and return only account names from MongoDB.
  const accounts = await db.collection('users').aggregate([
    {$match:{_id:{$in:admin.messageWatchIDs}}},
    {$project:{username:1, threads:{$objectToArray:{$ifNull:['$inbox.threads',{}]}}}},
    {$unwind:'$threads'},
    {$match:{'threads.v.thread':{$elemMatch:{inbound:true, date}}}},
    {$group:{_id:'$_id', username:{$first:'$username'}}},
    {$sort:{username:1}},
    {$project:{_id:0, username:1}}
  ]).toArray();
  if (!accounts.length) return;
  await sendResendEmail({
    ...staffMail,
    subject:'New schlaugh messages for '+date,
    text:'New messages arrived for these accounts:\n\n'+accounts.map(a => a.username).join('\n')
  });
}

async function incrementStat(kind) {
  const date = pool.getCurDate();
  // Only the request that creates today's record runs the daily email checks.
  try {
    const result = await db.collection('stats').updateOne({_id:date}, {$inc:{[kind]:1}}, {upsert:true});
    if (!result.upsertedCount) return;
  } catch {
    return sendError(null, null, 'Error incrementing daily stats');
  }
  notifyNewMessages(date).catch(() => sendError(null, null, 'Message notification failed for '+date));
  const today = new Date();
  const dayOfYear = Math.ceil((today - new Date(today.getFullYear(),0,1)) / 86400000);
  if (dayOfYear % 7 === 0) {
    sendResendEmail({
      ...staffMail,
      subject:'day '+dayOfYear,
      html:'beep boop email is still working\n\n<3'
    }).catch(() => sendError(null, null, 'Weekly email failed for '+date));
  }
}

var createPost = function (req, res, errMsg, authorID, callback, date) {    //creates a postID and ref in the postDB
  if (!ObjectId.isValid(authorID)) {return callback({error:"invalid authorID format"});}
  authorID = getObjId(authorID);
  if (!date) {date = pool.getCurDate(-1)}
  genID(req, res, errMsg, 'posts', 7, function (newID) {
    var newPostObject = {
      _id: newID,
      date: date,
      authorID: authorID,
      num:0,
    }
    dbCreateOne(req, res, errMsg, 'posts', newPostObject, function (newID) {
      return callback({error:false, post_id:newID});
    });
  });
}

var nullPostFromPosts = function (req, res, errMsg, postID, callback) {
  var emptyPost = {date: null, authorID: null,};
  dbWriteByID(req, res, errMsg, 'posts', postID, emptyPost, function () {
    callback();
  });
}

var lowercaseTagRef = function (ref) {
  var newRef = {}
  for (var tag in ref) {
    if (ref.hasOwnProperty(tag)) {
      if (!newRef[tag.toLowerCase()]) {
        newRef[tag.toLowerCase()] = true;
      }
    }
  }
  return newRef;
}

var updateUserPost = function (req, res, errMsg, content, newTags, title, url, userID, user, tmrw, callback) {

  // lowercase copy of the newTags
  var newTagsLowerCased = lowercaseTagRef(newTags);
  //
  if (user.posts[tmrw]) {                               //edit existing
    // lowercase the existing tags
    var oldTagsLowerCased = lowercaseTagRef(user.posts[tmrw][0].tags);
    // check existing tags
    var badTagArr = [];
    for (var tag in oldTagsLowerCased) {
      if (oldTagsLowerCased.hasOwnProperty(tag)) {
        if (!newTagsLowerCased[tag]) {          // if the old tag is NOT a new tag too
          badTagArr.push(tag.toLowerCase());
        }
      }
    }
    deleteTagRefs(req, res, errMsg, badTagArr, tmrw, userID, function () {
      var newTagArr = [];
      for (var tag in newTagsLowerCased) {
        if (newTagsLowerCased.hasOwnProperty(tag)) {
          if (!oldTagsLowerCased[tag]) { // if the new tag is NOT an old tag too
            newTagArr.push(tag.toLowerCase());
          }
        }
      }
      createTagRefs(req, res, errMsg, newTagArr, tmrw, userID, function () {
        Object.assign(user.posts[tmrw][0], content);
        user.posts[tmrw][0].tags = newTags;
        user.posts[tmrw][0].title = title;
        user.posts[tmrw][0].url = url;
        return callback();
      });
    });
  } else {                                  //create new
    createPost(req, res, errMsg, userID, function (resp) {
      user.posts[tmrw] = [{
        ...content,
        tags: newTags,
        title: title,
        url: url,
        post_id: resp.post_id,
      }];
      //
      var tagArr = [];
      for (var tag in newTagsLowerCased) {    // add a ref in the tag db for each tag
        if (newTagsLowerCased.hasOwnProperty(tag)) {tagArr.push(tag.toLowerCase())}
      }
      createTagRefs(req, res, errMsg, tagArr, tmrw, userID, function () {
        return callback();
      });
    }, tmrw);
  }
}

var deletePost = function (req, res, errMsg, user, date, callback, drafts) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !user.posts[date]) {
    return sendError(req, res, errMsg+" post not found");
  }
  const post = user.posts[date][0];
  const pending = date === pool.getCurDate(-1);
  const expected = {['posts.'+date+'.0.post_id']:post.post_id};
  const update = {
    $unset:{['posts.'+date]:'', ['pendingUpdates.updates.'+date]:''},
    $pull:{postList:{date}, postListPending:{date}}
  };
  if (post.url && /^[a-zA-Z0-9_-]+$/.test(post.url)) update.$unset['customURLs.'+post.url] = '';
  if (drafts) update.$set = {drafts};
  dbUpdateByID(req, res, errMsg, 'users', user._id, update, function () {
    clearPostFromCache(date, user._id);
    const deadTags = Object.keys(post.tags || {}).map(tag => tag.toLowerCase());
    deleteTagRefs(req, res, errMsg, deadTags, date, user._id, function () {
      if (pending) return dbDeleteByID(req, res, errMsg, 'posts', post.post_id, callback);
      nullPostFromPosts(req, res, errMsg, post.post_id, callback);
    });
  }, expected);
}

// **** the "tagsByTag" db  is where we store references to posts, indexed by TAG, and in arrays sorted by date, oldest to newest
var multiTagIndexAddOrRemove = function (tagArr, date, authorID, creating, callback) {
  var count = tagArr.length;
  for (var i = 0; i < tagArr.length; i++) {
    tagIndexAddOrRemove(tagArr[i], date, authorID, creating, function (resp) {
      if (resp.error && count > 0) {
        count = -1;
        return callback({error:resp.error});
      } else {
        count--;
        if (count === 0) {
          return callback({error:false,});
        }
      }
    })
  }
}
var tagIndexAddOrRemove = function (tag, date, authorID, creating, callback) {
  tag = tag.toLowerCase();
  var postItem = {date:date, authorID:authorID, num:0};

  var nextInLine = 0;
  if (tagIndexOccupiedSign[tag]) {              // if there line, how long it?
    nextInLine = tagIndexOccupiedSign[tag].length +1;
  }

  var lineDecisions = function (resp) {
    if (tagIndexOccupiedSign[tag]) {  // on way out, if line, then tap person after you
      if (tagIndexOccupiedSign[tag][nextInLine]) {
        tagIndexOccupiedSign[tag][nextInLine]();
      } else {  // you are last in line, close the line
        delete tagIndexOccupiedSign[tag];
      }
    }
    if (resp.error) {return callback(resp);}
    else {return callback({error:false});}
  }

  var execute = function () {
    if (creating) {
      createTagIndexItem(tag, postItem, lineDecisions)
    } else {
      removeTagIndexItem(tag, postItem, lineDecisions)
    }
  }

  if (tagIndexOccupiedSign[tag]) {      // if there is a line, then get in line
    tagIndexOccupiedSign[tag].push(execute);
  } else {
    tagIndexOccupiedSign[tag] = [];
    execute();
  }
}
var tagIndexOccupiedSign = {};
var createTagIndexItem = function (tag, postItem, callback) {
  // check if tag listing is extant
  dbReadOneByID(null, null, null, 'tagsByTag', tag, null, function (tagListing) {
    if (tagListing && tagListing.error) {return callback({error:tagListing.error});}
    if (!tagListing) {                             // tag does not exist, make it
      var newTag = {_id: tag};
      newTag.list = [postItem];
      dbCreateOne(null, null, null, 'tagsByTag', newTag, function (newID) {
        if (newID.error) {return callback({error:newID.error});}
        else {return callback({error:false});}
      });
    } else {                                           // tag exists, add to it
      tagListing.list.push(postItem);
      dbWriteByID(null, null, null, 'tagsByTag', tag, tagListing, function (resp) {
        if (resp && resp.error) {return callback({error:resp.error});}
        else {return callback({error:false});}
      });
    }
  });
}
var removeTagIndexItem = function (tag, postItem, callback) {
  // check if tag listing is extant
  dbReadOneByID(null, null, null, 'tagsByTag', tag, null, function (tagListing) {
    if (tagListing && tagListing.error) {return callback({error:tagListing.error});}
    if (!tagListing) {return callback({error:false});} // tag does not exist, so can't be deleted...but it doesn't exist, so we're good?
    // tag exists, find the item to be removed
    for (var i = 0; i < tagListing.list.length; i++) {
      // this is potentially very slow, cycling through every post ever w/ that tag
      // since the posts are sorted, it could search faster, or at the very least just go from the end since most deletions will be recent, i think
      if (tagListing.list[i].date === postItem.date && String(tagListing.list[i].authorID) === String(postItem.authorID)) {
        tagListing.list.splice(i, 1);
        break;
      }
    }
    if (tagListing.list.length > 0) { // write the new array with the item taken out
      dbWriteByID(null, null, null, 'tagsByTag', tag, tagListing, function (resp) {
        if (resp && resp.error) {return callback({error:resp.error});}
        else {return callback({error:false});}
      });
    } else {                      // hde array is empty, delete the whole thing
      dbDeleteByID(null, null, null, 'tagsByTag', tag, function (resp) {
        if (resp && resp.error) {return callback({error:resp.error});}
        else {return callback({error:false});}
      });
    }
  });
}

// **** the "tagsByDate" db is where we store references to posts, indexed by DATE, then by tag for each day, then unsorted arrays for each date[tag]
var createTagRefs = function (req, res, errMsg, tagArr, date, authorID, callback) {
  if (tagArr.length === 0) {return callback();}
  //
  if (!ObjectId.isValid(authorID)) {return sendError(req, res, errMsg+"invalid authorID format");}
  authorID = getObjId(authorID);
  multiTagIndexAddOrRemove(tagArr, date, authorID, true, function (resp) {
    if (resp.error) {return sendError(req, res, errMsg+resp.error);}

    // check if dateBucket is extant
    dbReadOneByID(req, res, errMsg, 'tagsByDate', date, null, function (dateBucket) {
      if (!dateBucket) {                          // dateBucket does not exist, make it
        var newDateBucket = {_id: date,};
        newDateBucket.ref = {};
        for (var i = 0; i < tagArr.length; i++) {
          newDateBucket.ref[tagArr[i]] = [authorID];
        }
        dbCreateOne(req, res, errMsg, 'tagsByDate', newDateBucket, function () {
          return callback();
        });
      } else {                                     // dateBucket exists, add to it
        var tagObject = [authorID];
        for (var i = 0; i < tagArr.length; i++) {
          if (!checkObjForProp(dateBucket.ref, tagArr[i], tagObject)) { // is tag extant?
            dateBucket.ref[tagArr[i]].push(authorID);
          }
        }
        dbWriteByID(req, res, errMsg, 'tagsByDate', date, dateBucket, function () {
          return callback();
        });
      }
    });
  });
}
var deleteTagRefs = function (req, res, errMsg, tagArr, date, authorID, callback) {
  if (tagArr.length === 0) {return callback({date:date});}
  //
  if (!ObjectId.isValid(authorID)) {return sendError(req, res, errMsg+" invalid authorID format");}
  authorID = getObjId(authorID);
  multiTagIndexAddOrRemove(tagArr, date, authorID, false, function (resp) {
    if (resp.error) {return sendError(req, res, errMsg+resp.error);}

    dbReadOneByID(req, res, errMsg, 'tagsByDate', date, null, function (dateBucket) {
      if (!dateBucket) {return callback({date:date});}
      // for each tag to be deleted,
      for (var i = 0; i < tagArr.length; i++) {
        if (dateBucket.ref[tagArr[i]]) {
          var array = dateBucket.ref[tagArr[i]];
          for (var j = 0; j < array.length; j++) {
            if (String(array[j]) === String(authorID)) {
              array.splice(j, 1);
              break;
            }
          }
          if (array.length === 0) {
            delete dateBucket.ref[tagArr[i]];
          }
        }
      }
      dbWriteByID(req, res, errMsg, 'tagsByDate', date, dateBucket, function () {
        return callback({date:date});
      });
    });
  });
}
//

var parseInboundTags = function (tagString) {
  var tags = {};
  tagString = tagString.replace(/[^ a-zA-Z0-9-_!?@&*%:=+`"'~,]/g, '');
  var arr = tagString.match(/[ a-zA-Z0-9-_!?@&*%:=+`"'~]+/g);
  if (arr) {
    for (var i = 0; i < arr.length; i++) {
      arr[i] = arr[i].trim();
      if (arr[i] === '') {
        arr.splice(i,1);
      }
    }
    if (arr.length > 41) {return "this is not actually an 'error', this is just me preventing you from using this many tags. Do you <i>really</i> need this many tags?? Tell staff about this if you have legitimate reason for the limit to be higher. I might have drawn the line too low, i dunno, i had to draw it somewhere.<br><br>beep boop"}
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].length > 280) {return "this is not actually an 'error', it's just one of your tags is very long and I'm preventing you from submitting it. Do you <i>really</i> need that many characters in one tag?? I mean, maybe. Tell staff if you think there is good reason to nudge the limit higher. I just had to draw the line somewhere, lest someone submit the entire text of <i>Worth the Candle</i> as tags in an attempt to break the site.<br><br>enjoy your breakfast"}
      if (arr[i] === 'hasOwnProperty' || arr[i] === '__proto__') return "malformed request 119";
      tags[arr[i]] = true;
    }
  }
  return tags;
}

var validatePostTitle = function (string) {
  if (string.length > 140) {
    return {error: "this is not actually an 'error', this is just me preventing you from making a title this long. Do you really need it to be this long? I mean, maybe. Tell staff if you think there is good reason to nudge the limit higher. I just had to draw the line somewhere, lest someone submit the entire text of <i>Gödel, Escher, Bach</i> as a title in an attempt to break the site.<br><br>have a nice lunch"};
  }
  string = string.replace(/</g, '&lt;');
  string = string.replace(/>/g, '&gt;');
  return string;
}

var validatePostURL = function (user, date, string) {
  if (!string) {string = "";}
  if (!user || !user.posts) {return {error:"url validation: missing user data"};}
  if (!date) {return {error:"url validation: missing date"};}
  if (user.posts && user.posts[date] && user.posts[date][0].url) {
    if (user.posts[date][0].url === string) { // no change, we good
      return {user:user, url:string};
    } else {
      delete user.customURLs[user.posts[date][0].url]
    }
  }
  if (string === "") {
    return {user:user, url:string};
  }
  if (string.length > 60) {
    return {error: "this is not actually an 'error', this is just me preventing you from making a url >60 characters. Like, you really want it that long? <i>Short</i> urls are typically the thing people want? I mean, maybe. Tell staff if you think there is good reason to nudge the limit higher. I just had to draw the line somewhere, lest someone submit the entire text of <i>The Power Broker</i> as a url in an attempt to break the site.<br><br>remember to floss!"};
  }
  string = string.replace(/[^a-zA-Z0-9-_]/g, '');
  if (!user.customURLs) {user.customURLs = {}}
  if (user.customURLs[string]) {
    if (user.customURLs[string].date !== date) {
      var errorString = "you have already used this url for another post, if you wish to use it for this post, please go edit that post and unassign it first:<br><a class='special'  target='_blank' href='/"+user.username+"/"+string+"'>schlaugh.com/"+user.username+"/"+string+"</a>";
      return {deny: errorString};
    }
    // else, do nothing, the url is taken, for THIS post
  } else {
    user.customURLs[string] = {date: date}
  }
  return {user:user, url:string};
}

var sendError = function (req, res, errMsg) {
  // req and res are optional. if no req, then no user is associated w/ the error. if no res, then no response to the client about it
  // log it
  var newErrorLog = {
    error: errMsg,
    creationTime: new Date(),
  }
  if (req && req.session && req.session.user && req.session.user._id) {
    newErrorLog.user = req.session.user._id;
  }

  console.log('-----------',errMsg);

  dbCreateOne(req, res, null, 'errorLogs', newErrorLog, function () {
    // do nothing, don't report an error if reporting the error doesn't work, because loop
    // the "null" entry for the errMsg is also so that send Error isn't called again
  });

  //
  if (res) {  // so we can NOT notify the FE about an error, but still log it above
    errMsg = "ERROR! SORRY! Please screenshot this and note all details of the situation and tell staff. SORRY<br><br>" + errMsg;
    if (!res.headersSent) {
      res.send({error: errMsg});
    }
  }
}

// Bound both serialized post data and the overhead of small or negative entries.
const postCache = new Map();
const maxCacheBytes = 16 * 1024 * 1024;
let cachedBytes = 0;

function clearPostFromCache(date, userID) {
  const key = date + ':' + userID;
  const entry = postCache.get(key);
  if (entry) {
    cachedBytes -= entry.bytes;
    postCache.delete(key);
  }
}

function cachePost(date, id, post) {
  if (!pool.isStringValidDate(date)) return;
  const bytes = post ? BSON.calculateObjectSize(post) : 0;
  clearPostFromCache(date, id);
  if (bytes > maxCacheBytes) return;
  while (postCache.size >= 10000 || cachedBytes + bytes > maxCacheBytes) {
    const oldest = postCache.values().next().value;
    clearPostFromCache(oldest.date, oldest.id);
  }
  postCache.set(date + ':' + id, {date, id, post, bytes});
  cachedBytes += bytes;
}

var postsFromAuthorListAndDate = function (req, res, errMsg, authorList, date, postRef, callback) {
  let seen = {};
  let uniqueAuthors = [];
  for (var i = 0; i < authorList.length; i++) {
    if (!seen[authorList[i]]) {
        seen[authorList[i]] = true;
        uniqueAuthors.push(authorList[i]);
    }
  }

  // for getting posts by following for main feed, and all posts with tag on date,
  checkMultiUsersForUpdates(req, res, errMsg, uniqueAuthors, function () {

    const cacheDay = updateDay;
    var filteredAuthorList = [];
    var posts = [];
    for (const author of uniqueAuthors) {
      const entry = postCache.get(date + ':' + author);
      if (!entry) filteredAuthorList.push(author);
      else if (entry.post) {
        const post = entry.post;
        posts.push(postRef[post.post_id] ? {post_id:post.post_id} : post);
      }
    }

    readMultiUsers(req, res, errMsg, filteredAuthorList, {list:['username', 'iconURI'], dates:[date]}, function (users) {      
      for (var i = 0; i < users.length; i++) {
        if (users[i].posts && users[i].posts[date]) {
          //
          var post_id = null;
          if (users[i].posts[date][0].post_id) {post_id = users[i].posts[date][0].post_id}
          // strip out private posts
          if (!users[i].posts[date][0].private) {
            // if the postRef indicates that FE already has it, we don't need it again
            if (postRef[post_id]) {
              posts.push({post_id: post_id,});
            } else {
              var authorPic = getUserPic(users[i]);
              var post = {
                ...readContent(users[i].posts[date][0]),
                tags: users[i].posts[date][0].tags,
                post_id: post_id,
                author: users[i].username,
                authorPic: authorPic,
                _id: users[i]._id,
                date: date,
                title: users[i].posts[date][0].title,
                url: users[i].posts[date][0].url,
              }
              posts.push(post);
              if (cacheDay === updateDay) cachePost(date, users[i]._id, post);
            }
          }
        } else {
          if (cacheDay === updateDay) cachePost(date, users[i]._id, false);
        }
      }
      return callback({ error:false, posts:posts, });
    });
  });
}

var postsFromListOfAuthorsAndDates = function (req, res, errMsg, postList, postRef, callback) {
  // this is for bookmarkLists and sequences and tagPages
  if (postList.length === 0) {return callback({error:false, posts:[],});}
  // garbage to cover my inconsistent choice of author_id AND authorID
  var aID = "authorID";
  if (postList[0].author_id) {aID = "author_id"}
  // parse postList into authorList and postBook
  var postBook = {};
  for (var i = 0; i < postList.length; i++) {
    var listing = {date:postList[i].date ,pos:i};
    if (postBook[postList[i][aID]]) {
      postBook[postList[i][aID]].push(listing)
    } else {
      postBook[postList[i][aID]] = [listing];
    }
  }
  var authorList = [];
  for (var author in postBook) {
    if (postBook.hasOwnProperty(author)) {
      authorList.push(getObjId(author));
    }
  }
  //
  checkMultiUsersForUpdates(req, res, errMsg, authorList, function () {
    //
    var posts = [];
    var loop = function (i, callback) {
      if (!authorList[i]) {return callback();}
      //
      var dates = [];
      for (var j = 0; j < postBook[authorList[i]].length; j++) {
        dates.push(postBook[authorList[i]][j].date);
      }
      readUser(req, res, errMsg, authorList[i], {list:['username', 'iconURI',], dates}, function(user) {
        //
        var authorPic = getUserPic(user);
        //
        for (var j = 0; j < postBook[user._id].length; j++) {
          var date = postBook[user._id][j].date;
          if (user && user.posts && user.posts[date] && date <= pool.getCurDate()) {
            var post_id = null;
            if (user.posts[date][0].post_id) {post_id = user.posts[date][0].post_id}
            // strip out private posts
            if (user.posts[date][0].private) {
              // but leave this flag here to show that something was here before
              posts[postBook[user._id][j].pos] = {
                body: "<c><b>***post has been made private by author***</b></c>",
                tags: {},
                post_id: genRandString(8),
                author: "",
                authorPic: "",
                _id: "",
                date: date,
                private: true,
              };
              //
            } else if (postRef[post_id]) {    // they already have the post data
              posts[postBook[user._id][j].pos] = {
                post_id: post_id,
              };
            } else {                    // the normal case, send the data
              posts[postBook[user._id][j].pos] = {
                ...readContent(user.posts[date][0]),
                tags: user.posts[date][0].tags,
                title: user.posts[date][0].title,
                url: user.posts[date][0].url,
                post_id: post_id,
                author: user.username,
                authorPic: authorPic,
                _id: user._id,
                date: date,
              };
            }
          } else if (user && user.posts && user.posts[date]) {  // they bookmarked a future post lol
            posts[postBook[user._id][j].pos] = {
              body: `<a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"><c><b><i>***n i c e  t r y  p a l***</i></b></c></a>`,
              tags: {},
              post_id: genRandString(8),
              author: "",
              authorPic: "",
              _id: "",
              date: date,
            };
          } else {  // post not found, and/or the author is not found
            posts[postBook[user._id][j].pos] = {
              body: "<c><b>***post has been deleted by author***</b></c>",
              tags: {},
              post_id: genRandString(8),
              author: "",
              authorPic: "",
              _id: "",
              date: date,
            };
          }
        }
        return loop(i+1, callback);
      });
    }
    return loop(0, function () {
      return callback({error:false, posts:posts,});
    });
  });
}

var getAuthorListFromTagListAndDate = function (req, res, errMsg, tagList, date, callback) {
  // takes list of tags and a single date, returns list of authors with posts using at least one of the tags, on the date
  var authorList = [];
  if (!tagList || !tagList.length || !date) {
    return callback({authorList: authorList});
  }

  dbReadOneByID(req, res, errMsg, 'tagsByDate', date, null, function (dateBucket) {
    if (!dateBucket) {
      return callback({authorList: authorList});
    } else {
      for (var i = 0; i < tagList.length; i++) {
        if (dateBucket.ref[tagList[i].toLowerCase()]) {
          authorList = authorList.concat(dateBucket.ref[tagList[i].toLowerCase()]);
        }
      }
      for (var i = 0; i < authorList.length; i++) {
        if (typeof authorList[i] === 'string' && ObjectId.isValid(authorList[i])) {
          authorList[i] = getObjId(authorList[i]);
        }
      }
      return callback({authorList: authorList});
    }
  });
}

var genInboxTemplate = function () {
  return {threads: {}, list: [], updatedOn: pool.getCurDate(), pending: {}};
}

var idScreen = function (req, res, errMsg, callback) {
  if (!req.session || !req.session.user) {return sendError(req, res, errMsg+"no user session 6481");}
  if (!ObjectId.isValid(req.session.user._id)) {return sendError(req, res, errMsg+"invalid userID format");}
  return callback(getObjId(req.session.user._id));
}

var idCheck = function (req, callback) {
  if (!req.session.user) {return callback(false);}
  if (!ObjectId.isValid(req.session.user._id)) {return callback(false);}
  return callback(getObjId(req.session.user._id));
}

var snakeBank = [
  "https://i.imgur.com/2DEHbtK.png",
  "https://i.imgur.com/3djrDDm.png",
  "https://i.imgur.com/gocod1S.png",
  "https://i.imgur.com/5qKIE3P.jpeg",
  "https://i.imgur.com/XSKbAfT.jpeg",
  "https://i.imgur.com/zsTO3mS.jpeg",
];



// **** datebase operation functions **** //
var dbTimeOut = function (req, res, errMsg) {
  return sendError(req, res, errMsg+"database request timeout!");
}
var setDbTimer = function (req, res, errMsg) {
  var dbTimer = setTimeout(function () {
    dbTimer = null;
    return dbTimeOut(req, res, errMsg)
  }, 25000);
  return dbTimer;
}
var cancelDbTimer = function (timer, callback) {
  if (timer === null) { return; }
  clearTimeout(timer);
  return callback();
}

var getObjId = function (string) {
  return new ObjectId(string);
}
var getProjection = function (props, dates) {
  // both props and dates are arrays of strings
  var obj = {};
  if (props) {
    for (var i = 0; i < props.length; i++) {
      obj[props[i]] = 1;
    }
  }
  if (dates) {
    for (var i = 0; i < dates.length; i++) {
      obj["posts."+dates[i]] = 1;
    }
  }
  return {projection: obj};
}

// CRUD (or RRCUD) 
var dbReadOneByID = function (req, res, errMsg, collection, _id, projection, callback) {
  // 'collection' is the name of the database table, 'projection' is output from 'getProjection'
  // the "projection" object is actually an "options" object that contains a "projection" prop, but we never use any of the other options
  //
  if (typeof _id !== 'string') {
    if (typeof _id !== 'object' || !ObjectId.isValid(_id)) {
      return sendError(req, res, errMsg+'invalid ID on dbReadOneByID');
    }
  }

  var query = {_id: _id};
  var dbTimer = setDbTimer(req, res, errMsg);
  if (!projection) { projection = {}; }
  
  db.collection(collection).findOne(query, projection)
  .then(document => {
    cancelDbTimer(dbTimer, () => {
      if (callback) { callback(document); }
      //
      if (document && collection !== 'dbStats') {
        var size = BSON.calculateObjectSize(document);
        if (size) {
          size = Math.ceil(size/4000);
          incrementDbStat('read', size);
        }
      }
    })
  })
  .catch(err => {
    cancelDbTimer(dbTimer, () => {
      if (res) {
        return sendError(req, res, errMsg+err);
      } else if (callback) {
        return callback({error:err});
      }
    })
  });
}
var dbReadMany = function (req, res, errMsg, collection, idList, projection, callback) {
  // if no idList, then returns ALL docs in the collection
  var searchCriteria = {};
  if (idList) {
    searchCriteria['_id'] = {$in: idList};
  }
  var dbTimer = setDbTimer(req, res, errMsg);

  db.collection(collection).find(searchCriteria, projection).limit(1000)
  .toArray()
  .then(docs => {
    cancelDbTimer(dbTimer, function () {
      if (callback) {
        callback(docs);
      }
      //
      if (docs) {
        var size = BSON.calculateObjectSize(docs);
        if (size) {
          size = Math.ceil(size/4000);
          incrementDbStat('read', size)
        }
      }
    });
  })
  .catch(err => {
    cancelDbTimer(dbTimer, () => {
      if (res) {
        return sendError(req, res, errMsg+err);
      } else if (callback) {
        return callback({error:err});
      }
    })
  });
}

var dbCreateOne = function (req, res, errMsg, collection, object, callback) {
  // if 'object' has an _id field, that will be the indexed unique id for the document, otherwise mongo assigns an ObjectID
  var dbTimer = setDbTimer(req, res, errMsg);

  db.collection(collection).insertOne(object, null,)
  .then(document => {
    cancelDbTimer(dbTimer, () => {
      if (callback) { callback(document.insertedId); }
      //
      if (document && object && collection !== 'dbStats') {
        var size = BSON.calculateObjectSize(object);
        if (size) {
          size = Math.ceil(size/1000);
          incrementDbStat('write', size)
        }
      }
    })
  })
  .catch(err => {
    cancelDbTimer(dbTimer, () => {
      if (res) {
        if (errMsg) {
          return sendError(req, res, errMsg+err);
        }
      }
      else if (callback) {return callback({error:err});}
    })
  });
}

var dbWriteByID = function (req, res, errMsg, collection, _id, object, callback, expectedFields) {
  dbUpdateByID(req, res, errMsg, collection, _id, {$set:object}, callback, expectedFields);
}

var dbUpdateByID = function (req, res, errMsg, collection, _id, update, callback, expectedFields) {
  if (typeof _id !== 'string') {
    if (typeof _id !== 'object' || !ObjectId.isValid(_id)) {
      return sendError(req, res, errMsg+'invalid ID on dbWriteByID');
    }
  }

  var dbTimer = setDbTimer(req, res, errMsg);
  db.collection(collection).updateOne({...expectedFields, _id}, update)
  .then(document => {
    cancelDbTimer(dbTimer, () => {
      if (!document || (expectedFields && !document.matchedCount)) {
        if (res) {
          return sendError(req, res, errMsg+"db write error, could not find document");
        } else if (callback) {
          return callback({error:"db write error, could not find document"});
        }
      } else {
        if (callback) { callback(); }
        //
        if (collection !== 'dbStats') {
          var size = BSON.calculateObjectSize(update.$set && Object.keys(update).length === 1 ? update.$set : update);
          if (size) {
            size = Math.ceil(size/1000);
            incrementDbStat('write', size)
          }
        }
      }
    });
  })
  .catch(err => {
    cancelDbTimer(dbTimer, () => {
      if (res) {return sendError(req, res, errMsg+err);}
        else if (callback) {return callback({error:err});}
    });
  });
}

var dbDeleteByID = function (req, res, errMsg, collection, _id, callback) {
  if (typeof _id !== 'string') {
    if (typeof _id !== 'object' || !ObjectId.isValid(_id)) {
      return sendError(req, res, errMsg+'invalid ID on dbDeleteByID');
    }
  }
  var dbTimer = setDbTimer(req, res, errMsg);

  db.collection(collection).deleteOne({_id: _id})
  .then(result => {
    cancelDbTimer(dbTimer, () => {
      if (callback) { callback(); }
      //
      incrementDbStat('write', 1);
    })
  })
  .catch(err => {
    cancelDbTimer(dbTimer, () => {
      if (res) {return sendError(req, res, errMsg+err);}
      else if (callback) {return callback({error:err});}
    })
  });
}

// 
var incrementDbStat = function (kind, amount) {
  var date = pool.getCurDate();
  var errMsg = "error incrementing dbStat, on read<br><br>";
  dbReadOneByID(null, null, errMsg, 'dbStats', date, null, (stat) => {
    if (stat && stat.error) {
      // do not try to log an err to the DB about being unable to access the DB...
      return;
      // return sendError(null, null, errMsg+stat.error);
    }
    // does statBucket already exist for day?
    if (!stat) {
      var bucket = {_id: date,}
      bucket[kind] = amount;
      
      var errMsg = "error incrementing dbStat, on create<br><br>";
      dbCreateOne(null, null, errMsg, 'dbStats', bucket, (result) => {
        if (result && result.error) {return sendError(null, null, errMsg+result.error);}
        return;
      });

    } else {
      if (stat[kind]) { 
        stat[kind] += amount;
      } else {
        stat[kind] = amount;
      }
      
      var errMsg = "error incrementing dbStat, on update<br><br>";
      dbWriteByID(null, null, errMsg, 'dbStats', date, stat, (doc) => {
        if (doc && doc.error) {return sendError(null, null, errMsg+doc.error);}
        return;
      });

    }
  });
}

var readUser = function (req, res, errMsg, userID, propRef, callback) {
  if (!ObjectId.isValid(userID)) {return sendError(req, res, errMsg+"invalid userID format");}
  dbReadOneByID(req, res, errMsg, 'users', getObjId(userID), getProjection(propRef.list, propRef.dates), function (user) {
    callback(user);
  });
}

var readCurrentUser = function (req, res, errMsg, propRef, callback) {
  idScreen(req, res, errMsg, function (userID) {
    readUser(req, res, errMsg, userID, propRef, function(user) {
      if (!user) {
        return sendError(req, res, errMsg+"user not found");
      } else {
        callback(user);
      }
    });
  });
}

var readMultiUsers = function (req, res, errMsg, authorIdList, propRef, callback) {
  dbReadMany(req, res, errMsg, 'users', authorIdList, getProjection(propRef.list, propRef.dates), function (users) {
    callback(users);
  });
}

var writeToUser = function (req, res, errMsg, userObj, callback, expectedFields) {
  if (!callback) {res = null;}  // so if the thread isn't waiting for the write, then we don't try using res after it already sent later in the thread
  var userID = userObj._id;
  delete userObj._id; // this removes the id from what we are trying to write, since we never want to write an _id...
  if (!userID) {return sendError(req, res, errMsg+"missing _id on user object");}
  if (!ObjectId.isValid(userID)) {return sendError(req, res, errMsg+"invalid user ID format");}
  dbWriteByID(req, res, errMsg, 'users', getObjId(userID), userObj, function () {
    if (callback) {
      callback();
    }
  }, expectedFields);
}

var createUserUrl = function (req, res, errMsg, username, authorID, callback) {    //creates a listing in the userUrl collection
  if (!ObjectId.isValid(authorID)) {return sendError(req, res, errMsg+"invalid authorID format");}
  authorID = getObjId(authorID);
  var urlObject = {_id: username.toLowerCase(), authorID: authorID}
  dbCreateOne(req, res, errMsg, 'userUrls', urlObject, function () {
    return callback();
  });
}

var getUserIdFromName = function (req, res, errMsg, username, callback) {
  dbReadOneByID(req, res, errMsg, 'userUrls', username.toLowerCase(), null, function (user) {
    if (!user) {
      return callback(false);
    } else {
      return callback(user.authorID);
    }
  });
}


// admin
var adminGate = function (req, res, callback) {
  if (!req.session.user) {
    return return404author(req, res);
  } else {
    readCurrentUser(req, res, 'adminGate error', {list:['isAdmin',]}, function (user) {
      if (user && user.isAdmin === true) {
        callback();
      } else {
        return return404author(req, res);
      }
    });
  }
}

app.get('/admin', function(req, res) {
  adminGate(req, res, function () {
    var results = pool.runTests(
      [ //array of arrays, each inner array contains two statements that are supposed to be equal
        [pool.userNameValidate(), "empty string is not a valid username, sorry", "pool.userNameValidate()"],
        [pool.userNameValidate(0), false, "pool.userNameValidate(0)"],
        //
        [checkObjForProp({a: 23}, 'a', 23), false],
        [checkObjForProp({b: 12}, 'a', 23).a, 23],
        [checkObjForProp({b: 12}, 'a', 23).b, 12],
        //
        [checkLastTwoForPending([], false, "farts", 5, false), false],
        [checkLastTwoForPending([{date:2, inbound:true},{date:2, inbound:true},{date:2, inbound:true}], false, "farts", 5, false), false],
        [checkLastTwoForPending([{date:5, inbound:true},{date:2, inbound:true},{date:2, inbound:true}], false, "farts", 5, false), false],
        [checkLastTwoForPending([{date:5, inbound:true},{date:5, inbound:true},{date:5, inbound:true}], false, "farts", 5, false), false],
        [checkLastTwoForPending([{date:5, inbound:true},{date:5, inbound:true},{date:5, inbound:false}], false, "farts", 5, false)[2].body, "farts"],
        [checkLastTwoForPending([{date:5, inbound:true},{date:5, inbound:true},{date:5, inbound:false}], false, "farts", 5, false)[1].body, undefined],
        [checkLastTwoForPending([{date:5, inbound:true},{date:5, inbound:false},{date:5, inbound:true}], false, "farts", 5, false)[2].body, undefined],
        [checkLastTwoForPending([{date:5, inbound:true},{date:5, inbound:false},{date:5, inbound:true}], false, "farts", 5, false)[1].body, "farts"],
        //
        [bumpThreadList({updatedOn: pool.getCurDate(), pending:{5454:true, 1234:true, 9876:true}, list:[5454, 1234, 9876]}), false],
        [bumpThreadList({updatedOn: pool.getCurDate(1), threads:{5454:{unread:true}, 1234:{unread:true}, 9876:{unread:true}}, pending:{5454:true, 1234:true, 9876:true}, list:[5454, 1234, 9876]}).list.length, 3],
        [bumpThreadList({updatedOn: pool.getCurDate(1), threads:{5454:{unread:true}, 1234:{unread:true}, 9876:{unread:true}}, pending:{5454:true, 1234:true, 9876:true}, list:[]}).list.length, 3],
        [bumpThreadList({updatedOn: pool.getCurDate(1), threads:{5454:{unread:true}, 1234:{unread:true}, 9876:{unread:true}}, pending:{5454:true, 1234:true, 9876:true}, list:[54545, 12354, 9876]}).list.length, 5],
        //
        [removeListRefIfRemovingOnlyMessage({threads:{1:{},2:{thread:[]},3:{}}, list:[1,2,3]}, 2, true, 3).length, 2],
        [removeListRefIfRemovingOnlyMessage({threads:{1:{},2:{thread:[7,7,7,7]},3:{}}, list:[1,2,3]}, 2, true, 3), false],
        [removeListRefIfRemovingOnlyMessage({threads:{1:{},2:{thread:[{date:8}]},3:{}}, list:[1,2,3]}, 2, true, 3), false],
        [removeListRefIfRemovingOnlyMessage({threads:{1:{},2:{thread:[{date:3}]},3:{}}, list:[8,6,1,2,3]}, 2, true, 3).length, 4],
        //
        [getProjection(['username', 'iconURI', 'pendingUpdates', 'bio'], ['2020-03-01']).projection.fish, undefined],
        [getProjection(['username', 'iconURI', 'pendingUpdates', 'bio'], ['2020-03-01']).projection.iconURI, 1],
        [getProjection(['username', 'iconURI', 'pendingUpdates', 'bio'], ['2020-03-01']).projection['posts.2020-03-01'], 1],
      ]
    );
    res.render('admin', { results:results });
  });
});

app.post('/admin/watchMessages', function(req, res) {
  adminGate(req, res, async function () {
    const id = req.body?.userID;
    if (typeof id !== 'string' || !ObjectId.isValid(id)) return res.send({error:'Invalid user ID'});
    try {
      const users = db.collection('users');
      const target = await users.findOne({_id:getObjId(id)}, {projection:{username:1}});
      if (!target) return res.send({error:'User not found'});
      const admin = await getAdminAccount();
      if (!admin) return res.send({error:'Admin account not found'});
      const result = await users.updateOne({_id:admin._id}, {$addToSet:{messageWatchIDs:target._id}});
      if (!result.matchedCount) return res.send({error:'Admin account not found'});
      res.send({username:target.username, added:!!result.modifiedCount});
    } catch {
      sendError(req, res, 'Could not update the message notification list');
    }
  });
});

app.post('/admin/resetCodes', function(req, res) {
  adminGate(req, res, async function () {
    try {
      const records = await db.collection('users').aggregate([
        {$unwind:'$recoveryLinks'},
        {$match:{'recoveryLinks.expiresAt':{$gt:new Date(Date.now())},'recoveryLinks.attempts':{$lt:5}}},
        {$project:{attempts:'$recoveryLinks.attempts',expiresAt:'$recoveryLinks.expiresAt'}},
        {$limit:1000}
      ]).toArray();
      res.send(records);
    } catch {
      sendError(req, res, 'Unable to list recovery requests.');
    }
  });
});

app.post('/admin/getPostCache', function(req, res) {
  adminGate(req, res, function () {
    const snapshot = Object.create(null);
    for (const {date, id, post} of postCache.values()) {
      (snapshot[date] ??= {})[id] = post;
    }
    return res.send(snapshot);
  });
});

app.post('/admin/errorLogs', function(req, res) {
  adminGate(req, res, function () {
    dbReadMany(req, res, 'errorLogs errMsg', 'errorLogs', null, {}, function (logs) {
      return res.send(logs);
    });
  });
});

app.post('/admin/users', function(req, res) {
  adminGate(req, res, function () {
    var props = ['_id', 'username'];
    if (req.body.text && typeof req.body.text === 'string') {
      props.push(req.body.text);
    }
    readMultiUsers(req, res, '/admin/users errMsg', null, {list:props,}, function (users) {
      return res.send(users);
    });
  });
});

app.post('/admin/userUrls', function(req, res) {
  adminGate(req, res, function () {
    dbReadMany(req, res, 'userUrls errMsg', 'userUrls', null, null, function (userUrls) {
      return res.send(userUrls);
    });
  });
});

app.post('/admin/stats', function(req, res) {
  adminGate(req, res, function () {
    dbReadMany(req, res, 'stats errMsg', 'stats', null, null, function (stats) {
      return res.send(stats);
    });
  });
});

app.post('/admin/user', function(req, res) {
  var errMsg = "buggon /admin/user<br><br>"
  adminGate(req, res, function () {
    if (req.body.name) {
      getUserIdFromName(req, res, errMsg, req.body.name, function (userID) {
        if (!userID) {
          return res.send({error:"username not found"});
        } else {
          readUser(req, res, errMsg, userID, {}, function(user) {
            if (!user) {user = {user:"username found, but user not found"}}
            return res.send(user);
          });
        }
      });
    } else {
      readUser(req, res, errMsg, req.body.id, {}, function(user) {
        if (!user) {user = {user:"user not found"}}
        return res.send(user);
      });
    }
  });
});

app.post('/admin/getDbStats', function(req, res) {
  adminGate(req, res, function () {
    dbReadMany(req, res, 'dbStats errMsg', 'dbStats', null, null, function (stats) {
      return res.send(stats);
    });
  });
});

app.post('/admin/getPost', function(req, res) {
  adminGate(req, res, function () {
    dbReadOneByID(req, res, '/admin/getPost errMsg', 'posts', req.body._id, null, function (post) {
        if (!post) {return res.send({error:"post not found"});}
        //
        readUser(req, res, "errMsg", post.authorID, {dates:[post.date]}, function(user) {
          if (!user) {
            return sendError(req, res, errMsg+"user not found");
          } else {
            return res.send({error:false, post:user.posts[post.date][0]});
          }
        });
      }
    );
  });
});

app.post('/admin/getSessions', function (req, res) {
  adminGate(req, res, function () {
    var obj = {};
    for (var id in sessions) {
      if (sessions.hasOwnProperty(id)) {
        obj[id] = {}
        for (var key in sessions[id]) {
          if (Object.hasOwn(sessions[id], key)) {
            obj[id][key] = {isEditorOpen: sessions[id][key].isEditorOpen,}
            if (sessions[id][key].lastPing) {
              obj[id][key].lastPing = new Date(sessions[id][key].lastPing).toString();
            }
          };
        }
      }
    }
    return res.send(obj);
  });
});

app.post('/admin/schlaunquer', function(req, res) {
  adminGate(req, res, function () {
    dbReadMany(req, res, 'schlaunquerMatches errMsg', 'schlaunquerMatches', null, null, function (matches) {
      return res.send(matches);
    });
  });
});

app.post('/admin/getTagsOfDate', function(req, res) {
  adminGate(req, res, function () {
    dbReadOneByID(req, res, 'errMsg', 'tagsByDate', req.body.date, null, function (newDateBucket) {
      return res.send({old:oldDateBucket, new:newDateBucket});
    });
  });
});

app.post('/admin/getTag', function(req, res) {
  adminGate(req, res, function () {
    dbReadOneByID(req, res, 'errMsg', 'tagsByTag', req.body.tag, null, function (tagBucket) {
      return res.send(tagBucket);
    });
  });
});

app.post('/admin/deletePost', function(req, res) {
  adminGate(req, res, function () {
    if (!req.body.post_id) {return res.send({error:"malformed request 6813"});}

    dbReadOneByID(req, res, 'adminErrMsg', 'posts', req.body.post_id, getProjection(['date','authorID']), function (post) {
      if (!post) {return res.send({error:"post not found! we can't delete what don't exist!"});}
      if (!post.authorID) {return res.send({error:"missing authorID... is this post already deleted?"});}
      if (!post.date) {return res.send({error:"the post data does not include a date? but it did have an authorID????"});}

      readUser(req, res, 'adminErrMsg', post.authorID, {list:['posts']}, function (user) {
        // before changing anything, verify the postID corresponds with the date
        if (user.posts[post.date] && user.posts[post.date][0].post_id === req.body.post_id) {
          deletePost(req, res, 'adminErrMsg', user, post.date, function () {
            return res.send({error:false});
          });
        } else {return res.send({error:"postID and date miscoresponce"});}
      });
    });
  });
});

app.post('/admin/deleteUser', function(req, res) {
  adminGate(req, res, function () {
    if (!req.body.user_id) {return res.send({error:"malformed request 6817"});}
    
    readUser(req, res, 'adminErrMsg', req.body.user_id, {}, function (user) {
      if (!user) {return res.send({error:"user not found"});}

      dbDeleteByID(req, res, 'adminErrMsg', 'users', user._id, function (resp) {
        if (resp && resp.error) {return res.send({error:resp.error});}
        dbDeleteByID(req, res, 'adminErrMsg', 'userUrls', user.username, function (resp) {
          if (resp && resp.error) {return res.send({error:resp.error});}
          return res.send({error:false});
        });
      });
    });
  });
});

app.post('/admin/verifyEmail', function(req, res) {
  adminGate(req, res, function () {
    var errMsg = "email verification error<br><br>";
    if (!req.body.email || !req.body.username) {return sendError(req, res, errMsg+"malformed request");}
    getUserIdFromName(req, res, errMsg, req.body.username, function (userID) {
      if (!userID) { return res.send({error:"username not found"}); }
      readUser(req, res, 'adminErrMsg', userID, {list:['email']}, function (user) {
        if (!user.email) {res.send({error: false, match:false});}
        else {
          bcrypt.compare(req.body.email, user.email, function(err, isMatch){
            if (err) {return sendError(req, res, errMsg+err);}
            else if (isMatch) {
              res.send({error: false, match:true});
            } else {
              res.send({error: false, match:false});
            }
          });
        }
      });
    });
  });
});

// ********** clicker game *********** //
app.get('/~click', function(req, res) {
  renderLayout(req, res, {panel:"clicker"});
});
app.post('/~clicker', function(req, res) {
  var errMsg = "error fetching clicker game info<br><br>";
  idCheck(req, function (userID) {
    getUserIdFromName(req, res, errMsg, "admin", function (adminUserID) {
      readUser(req, res, errMsg, adminUserID, {list:['clicker',]}, function(admin) {
        if (!admin) {return sendError(req, res, errMsg+"data not found");}
        // if game not init, then init
        if (!admin.clicker) {admin.clicker = {totalScore:0, lastClickDate:pool.getCurDate(), clickerRef:{}}}
        // perform night audit if needed
        if (admin.clicker.lastClickDate !== pool.getCurDate()) {
          admin.clicker.lastClickDate = pool.getCurDate();
          for (var personWhoClicked in admin.clicker.clickerRef) {
            if (admin.clicker.clickerRef.hasOwnProperty(personWhoClicked)) {
              admin.clicker.totalScore++;
            }
          }
          admin.clicker.clickerRef = {};
        }
        //
        var signedIn = false;
        var eligible = false;
        if (userID) {
          signedIn = true;
          if (!admin.clicker.clickerRef[userID]) {
            eligible = true;
          }
        }
        writeToUser(req, res, errMsg, admin, function () {
          return res.send({totalScore:admin.clicker.totalScore, signedIn:signedIn, eligible:eligible});
        });
      })
    })
  })
});
app.post('/~clickClicker', function(req, res) {
  var errMsg = "error executing click<br><br>";
  idScreen(req, res, errMsg, function (userID) {
    getUserIdFromName(req, res, errMsg, "admin", function (adminUserID) {
      readUser(req, res, errMsg, adminUserID, {list:['clicker',]}, function(admin) {
        if (!admin) {return sendError(req, res, errMsg+"data not found");}
        if (!admin.clicker || !admin.clicker.lastClickDate || admin.clicker.lastClickDate !== pool.getCurDate()) {
          return sendError(req, res, errMsg+"malformed request 318");
        } else if (admin.clicker.clickerRef[userID]) {
          sendError(req, res, errMsg+"pretty sneaky sis!");
        } else {
          admin.clicker.clickerRef[userID] = true;
          writeToUser(req, res, errMsg, admin, function () {
            return res.send({error:false});
          });
        }
      });
    });
  });
});


// ********** schlaunquer game *********** //
app.get('/~schlaunquer', function(req, res) {
  renderLayout(req, res, {panel:"schlaunquer"});
});
app.get('/~schlaunquer/:game_id', function(req, res) {
  renderLayout(req, res, {panel:"schlaunquer", game_id:req.params.game_id});
});
app.get('/~schlaunquer/:game_id/:day', function(req, res) {
  renderLayout(req, res, {panel:"schlaunquer", game_id:req.params.game_id, day:req.params.day});
});
app.post('/~getSchlaunquer', function(req, res) {
  var errMsg = "error fetching schlaunquer game info<br><br>";
  if (!req.body.game_id) {return sendError(req, res, errMsg+"malformed request 6048");}
  idCheck(req, function (userID) {
    dbReadOneByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, null, function (match) {
      if (!match) {return res.send({notFound:true});}

      var updateMatch = schlaunquer.nightAudit(match);

      if (updateMatch) {
        // now save audit to DB
        dbWriteByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, updateMatch, function () {
          return schlaunquer.tidyUp(userID, updateMatch, res, errMsg);
        });
      } else {
        return schlaunquer.tidyUp(userID, match, res, errMsg);
      }
    });
  });
});
app.post('/~moveSchlaunquer', function(req, res) {
  var errMsg = "error updating schlaunquer<br><br>";
  if (!req.body.game_id) {return sendError(req, res, errMsg+"malformed request 5048");}
  idScreen(req, res, errMsg, function (userID) {
    dbReadOneByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, null, function (match) {
      if (!match) {return sendError(req, res, errMsg+'match not found? 8871, please refresh and try again');}

      var match = schlaunquer.validateMove(match, req, res, userID);
      if (match.error) { return sendError(req, res, errMsg+match.error);}

      // all requirements have been met, save the move
      dbWriteByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, match, function () {
        return res.send({error:false});
      });
    });
  });
});
app.post('/~initSchlaunquerMatch', function(req, res) {
  var errMsg = "failed schlaunquer match creations<br><br>";
  if (!req.body.players || !Number.isInteger(req.body.players)) {return sendError(req, res, errMsg+"malformed request 9048");}
  if (!(req.body.players === 6 || req.body.players === 3 || req.body.players === 4 || req.body.players === 2)) {return sendError(req, res, errMsg+"malformed request 9046");}
  readCurrentUser(req, res, errMsg, {list:['username', 'iconURI', 'games']}, function (user) {
    //
    if (user.games && user.games.schlaunquer && user.games.schlaunquer.pending) {
      var count = 0;
      for (var match in user.games.schlaunquer.pending) {if (user.games.schlaunquer.pending.hasOwnProperty(match)) {
        count++;
      }}
    }
    if (count > 20) {return sendError(req, res, errMsg+`woah there cowboy!<br>it seems you're already enrolled in an awful lot of schlaunquer matches. If you'd genuinely like to create additional matches, message @staff and I can bump the limit higher for you. I had to put the limit somewhere and I did not imagine anyone would legitimately want to be in this many matches at once`);}

    //
    genID(req, res, errMsg, 'schlaunquerMatches', 7, function (newID) {
      //
      var match = {}
      match._id = newID;
      match.totalPlayers = req.body.players;
      match.lastUpdatedOn = pool.getCurDate();
      match.gameState = "pending";
      match.version = 2;
      //
      if (req.body.opaqueEnemyUnits) {
        match.opaqueEnemyUnits = true;
      }
      //
      match.spawnValue = schlaunquer.gameRef.spawnValue;
      if (typeof req.body.spawnValue !== "undefined" && Number.isInteger(req.body.spawnValue) && req.body.spawnValue > -1) {match.spawnValue = req.body.spawnValue;}
      //
      // match.unitCap = schlaunquer.gameRef.unitCap;
      // if (typeof req.body.unitCap !== "undefined" && Number.isInteger(req.body.unitCap) && req.body.unitCap > -1) {match.unitCap = req.body.unitCap;} 
      //
      match.players = {};
      var pic = getUserPic(user);
      match.players[user._id] = {
        username: user.username,
        iconURI: pic,
      }
      
      //
      dbCreateOne(req, res, errMsg, 'schlaunquerMatches', match, function () {
        if (!user.games) {user.games = {}};
        if (!user.games.schlaunquer) {user.games.schlaunquer = {}};
        if (!user.games.schlaunquer.pending) {user.games.schlaunquer.pending = {}};
        user.games.schlaunquer.pending[match._id] = true;
        //
        writeToUser(req, res, errMsg, user, function () {
          return res.send({error:false, game_id:match._id});
        });
      });
    });
  });
});
app.post('/~joinSchlaunquerMatch', function(req, res) { // also handles de-joining
  var errMsg = "failed schlaunquer join<br><br>";
  if (!req.body.game_id) {return sendError(req, res, errMsg+"malformed request 7048");}
  readCurrentUser(req, res, errMsg, {list:['username', 'iconURI', 'games']}, function (user) {
    dbReadOneByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, null, function (match) {
      if (!match) {return sendError(req, res, errMsg+'match not found');}
      if (!match.gameState || match.gameState !== "pending") {return sendError(req, res, errMsg+'this match is not accepting entrants');}
      if (!match.lastUpdatedOn || match.lastUpdatedOn !== pool.getCurDate()) {return sendError(req, res, errMsg+'match is out of date');}
      //
      if (!match.pendingPlayers) {match.pendingPlayers = {};}
      var empty = false;
      if (req.body.remove) {
        delete match.pendingPlayers[user._id];
        delete match.players[user._id];
        delete user.games.schlaunquer.pending[req.body.game_id];
        // check if match is now empty, and should be deleted
        empty = true;
        for (var player in match.pendingPlayers) {if (match.pendingPlayers.hasOwnProperty(player)) {
          empty = false;
          break;
        }}
        for (var player in match.players) {if (match.players.hasOwnProperty(player)) {
          empty = false;
          break;
        }}
      } else {
        if (match.players[user._id]) { // don't add a player that's already enrolled
          return sendError(req, res, errMsg+'user is already registered for this match');
        }
        
        var pic = getUserPic(user);
        match.pendingPlayers[user._id] = {
          username: user.username,
          iconURI: pic,
        };
        if (!user.games) {user.games = {}};
        if (!user.games.schlaunquer) {user.games.schlaunquer = {}};
        if (!user.games.schlaunquer.pending) {user.games.schlaunquer.pending = {}};
        user.games.schlaunquer.pending[req.body.game_id] = true;
      }
      writeToUser(req, res, errMsg, user, function () {
        if (empty) {
          dbDeleteByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, function () {
            return res.send({error:false});
          });
        } else {
          dbWriteByID(req, res, errMsg, 'schlaunquerMatches', req.body.game_id, match, function () {
            return res.send({error:false});
          });
        }
      });
    });
  });
});
app.post('/~checkPendingSchlaunquerMatches', function(req, res) {
  var errMsg = "failed pending schlaunquer match check<br><br>";
  readCurrentUser(req, res, errMsg, {list:['games']}, function (user) {
    if (!user.games || !user.games.schlaunquer || !user.games.schlaunquer.pending) {return res.send({noUpdate:true});}
    if (user.games.schlaunquer.matchListsLastUpdatedOn === pool.getCurDate()) {return res.send({noUpdate:true});}


    user.games.schlaunquer.matchListsLastUpdatedOn = pool.getCurDate();

    checkPendingSchlaunquerMatches(req, res, errMsg, user, function (user) {
      checkActiveSchlaunquerMatches(req, res, errMsg, user, function (user) {
        writeToUser(req, res, errMsg, user, function () {
          return res.send(user.games.schlaunquer);
        });
      });
    });
  });
});
var checkPendingSchlaunquerMatches = function (req, res, errMsg, user, callback, matchArr, i) {
  if (!i) { // init
    i = 0;
    matchArr = [];
    for (var match in user.games.schlaunquer.pending) {if (user.games.schlaunquer.pending.hasOwnProperty(match)) {
      matchArr.push(match);
    }}
    if (matchArr.length === 0) {
      return callback(user);
    }
  }
  //
  dbReadOneByID(req, res, errMsg, 'schlaunquerMatches', matchArr[i], null, function (match) {
    if (!match) {return sendError(req, res, errMsg+"match "+matchArr[i]+" not found");}

    var updatedMatch = schlaunquer.nightAudit(match);

    // move/remove the match in the user's records if necesary
    var curMatch = updatedMatch || match;
    if (curMatch.gameState !== 'pending') {
      delete user.games.schlaunquer.pending[matchArr[i]];
      //
      if (curMatch.players[user._id]) {   // are they in the game?
        if (!user.games.schlaunquer[curMatch.gameState]) {user.games.schlaunquer[curMatch.gameState] = {}}
        user.games.schlaunquer[curMatch.gameState][matchArr[i]] = true;
      }
    }

    // save the updated match
    if (updatedMatch) {
      dbWriteByID(req, res, errMsg, 'schlaunquerMatches', matchArr[i], updatedMatch, function () {
        i++;
        if (matchArr.length === i) { return callback(user);}
        else {return checkPendingSchlaunquerMatches(req, res, errMsg, user, callback, matchArr, i);}
      });
    } else {
      i++;
      if (matchArr.length === i) { return callback(user);}
      else {return checkPendingSchlaunquerMatches(req, res, errMsg, user, callback, matchArr, i);}
    }
  });
}
var checkActiveSchlaunquerMatches = function (req, res, errMsg, user, callback) {
  // this is a passive check of if a match victor has already been declared,
  // we do NOT want this to actually go through and perform an audit and check for victory on these matches
  if (!user.games || !user.games.schlaunquer || !user.games.schlaunquer.active) {return callback(user);}
  var matchArr = [];
  for (var match in user.games.schlaunquer.active) {if (user.games.schlaunquer.active.hasOwnProperty(match)) {
    matchArr.push(match);
  }}
  if (matchArr.length === 0) { return callback(user); }
  if (!user.games.schlaunquer.finished) {user.games.schlaunquer.finished = {}}

  dbReadMany(req, res, errMsg, 'schlaunquerMatches', matchArr, getProjection(['victor','dates','players']), function (matchList) {
    for (var i = 0; i < matchList.length; i++) {
      if (matchList[i].victor && !matchList[i].dates[pool.getCurDate()]) {  // if there IS a map for today, then the game ended today, and we want to leave it in active until tomorrow
        user.games.schlaunquer.finished[matchList[i]._id] = true;
        delete user.games.schlaunquer.active[matchList[i]._id];
      } else if (matchList[i].players[user._id].active === false) {
        user.games.schlaunquer.active[matchList[i]._id] = 'dead';
      }
    }
    return callback(user);
  });
}
app.post('/~setSchlaunquerReminder', function(req, res) {
  var errMsg = "schlaunquer reminder status not successfully updated<br><br>";
  if (!req.body || !req.body.date || !pool.isStringValidDate(req.body.date)) {return sendError(req, res, errMsg+"malformed request 294");}
  readCurrentUser(req, res, errMsg, {list:['games']}, function (user) {
    //
    if (!user.games) {user.games = {}};
    if (!user.games.schlaunquer) {user.games.schlaunquer = {}};
    user.games.schlaunquer.remindNextOn = req.body.date;
    //
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});
app.post('/~setSchlaunquerBookmark', function(req, res) {
  var errMsg = "schlaunquer bookmark not successfully updated<br><br>";
  if (!req.body || !req.body.game_id) {return sendError(req, res, errMsg+"malformed request");}
  readCurrentUser(req, res, errMsg, {list:['games']}, function (user) {

    //
    if (!user.games) {user.games = {}};
    if (!user.games.schlaunquer) {user.games.schlaunquer = {}};
    if (!user.games.schlaunquer.bookmarked) {user.games.schlaunquer.bookmarked = {};}
    //
    if (req.body.remove) {
      delete user.games.schlaunquer.bookmarked[req.body.game_id];
    } else {
      user.games.schlaunquer.bookmarked[req.body.game_id] = true;
    }
    //
    writeToUser(req, res, errMsg, user, function () {
      res.send(user.games.schlaunquer.bookmarked);
    });
  });
});



// main page, and panels
app.get('/', function(req, res) {
  var data = {panel:"posts"};
  if (!req.session.user) {
    incrementStat("rawLoads");
    data.allowIndexing = true;
  }
  renderLayout(req, res, data);
});
app.get('/~posts', function(req, res) {
  renderLayout(req, res, {panel:"posts"});
});
app.get('/~write', function(req, res) {
  renderLayout(req, res, {panel:"write"});
});
app.get('/~inbox', function(req, res) {
  renderLayout(req, res, {panel:"inbox"});
});
app.get('/~settings', function(req, res) {
  renderLayout(req, res, {panel:"settings"});
});

// payload
app.get('/~payload', function(req, res) {
  // for the "cookieless" version this should be a POST
  if (!req.session.user) {return sendError(req, res, "no user session 7194");}
  else {
    getPayload(req, res, function (payload) {
      if (!payload) {return sendError(req, res, "failure to retrieve payload, 7195");}
      return res.send({payload:payload});
    });
  }
});

app.get('/~following', function (req, res) {
  var errMsg = "unable to get following data<br><br>";
  readCurrentUser(req, res, errMsg, {list:['following',]}, function (user) {
    readMultiUsers(req, res, errMsg, user.following, {list:['username', 'iconURI'],}, function (users) {
      var followingList = [];
      for (var i = 0; i < users.length; i++) {
        var pic = getUserPic(users[i]);
        followingList.push({
          name: users[i].username,
          _id: users[i]._id,
          pic: pic,
        });
      }
      return res.send({followingList:followingList});
    });
  });
});


const sessions = {};
const editorIdleMs = 120000;

function touchEditor(userID, key) {
  const tabs = sessions[userID] ??= Object.create(null);
  const tab = tabs[key] ??= {};
  if (Date.now() - tab.lastPing > editorIdleMs) tab.isEditorOpen = false;
  tab.lastPing = Date.now();
  return tab;
}

function validEditorKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 64;
}
const pollSignedOut = {error:"you've been signed out. copy any unsaved writing before refreshing to sign in again."};
// check for pendingPost changes and openEditors
app.post('/~pingPong', function(req, res) {
  if (!req.session.user) {
    return res.send(pollSignedOut);
  }
  var errMsg = "failure to check for pendingPost update<br><br>";
  if (!req.body || !validEditorKey(req.body.key)) {return sendError(req, res, errMsg+"malformed request 117");}
  idScreen(req, res, errMsg, function (userID) {
    var frequency = 25; // seconds between pings
    //
    const tab = touchEditor(userID, req.body.key);
    //
    var openEditorCount = clearGarbageAndCountEditors(userID);
    // have editors expired such that this client needs an update?
    if ((req.body.editorOpenElsewhere && openEditorCount === 0) || (req.body.editorOpenElsewhere && openEditorCount === 1 && tab.isEditorOpen)) {
      return res.send({key:req.body.key, editorOpenElsewhere:false});
    } else if (req.body.editorOpenElsewhere === undefined) {              // init
      if (openEditorCount > 1 || (openEditorCount === 1 && !tab.isEditorOpen)) {
        return res.send({key:req.body.key, editorOpenElsewhere:true});
      } else {
        return res.send({key:req.body.key, editorOpenElsewhere:false});
      }
    } else {
      const key = req.body.key;
      tab.response = res;
      const timer = tab.timer = setTimeout(function () {
        if (!res.headersSent && !res.destroyed) res.send({key});
      }, frequency*1000);
      res.once('close', function () {
        clearTimeout(timer);
        if (tab.response === res) {
          delete tab.response;
          delete tab.timer;
        }
      });
    }
  });
});

var clearGarbageAndCountEditors = function (userID) {
  var count = 0;
  const now = Date.now();
  for (var key in sessions[userID]) {
    if (Object.hasOwn(sessions[userID], key)) {
      if (now - sessions[userID][key].lastPing > editorIdleMs) {  // if it's been > 2min since last ping
        delete sessions[userID][key];
      } else if (sessions[userID][key].isEditorOpen) {
        count++;
      }
    }
  }
  return count;
}

app.post('/~postEditorOpen', function(req, res) {
  var errMsg = "failure to update openEditor status<br><br>";
  if (!req.body || !validEditorKey(req.body.key)) {return sendError(req, res, errMsg+"malformed request 118");}
  idScreen(req, res, errMsg, function (userID) {
    const tab = touchEditor(userID, req.body.key);
    //
    tab.isEditorOpen = !!req.body.isEditorOpen;
    //
    pongAllClients(userID);
    res.send({error:false});
  });
});

var pongAllClients = function (userID, activeKey, post) {
  const deliveries = [];
  var openEditorCount = clearGarbageAndCountEditors(userID);
  for (var key in sessions[userID]) {
    if (Object.hasOwn(sessions[userID], key)) {
      var submittedHere = false;
      var includePost = undefined;
      var editorOpenElsewhere = false;
      clearTimeout(sessions[userID][key].timer);
      if (sessions[userID][key].response && !sessions[userID][key].response.headersSent) {
        if (activeKey && activeKey === key) {submittedHere = true}
        else {includePost = post;}
        if (openEditorCount > 1 || (openEditorCount === 1 && !sessions[userID][key].isEditorOpen)) {
          editorOpenElsewhere = true
        }
        const response = sessions[userID][key].response;
        // Claim this exact response before awaiting MongoDB. A new poll can reuse the key.
        delete sessions[userID][key].response;
        const message = {key, editorOpenElsewhere, post:includePost, submittedHere};
        if (includePost === undefined) response.send(message);
        else deliveries.push({response, message});
      }
    }
  }
  if (!deliveries.length) return;
  // One fresh lookup for all waiting tabs, including notifications of a deletion.
  db.collection('users').findOne({_id:new ObjectId(userID)}, {projection:{sessionVersion:1}})
    .then(user => {
      for (const {response, message} of deliveries) {
        if (response.destroyed || response.headersSent) continue;
        const poll = response.locals.poll;
        const valid = user && poll && poll.version === (user.sessionVersion ?? 0) && Date.now() < poll.deadline;
        response.send(valid ? message : pollSignedOut);
      }
    }, () => {
      for (const {response} of deliveries) {
        if (!response.destroyed && !response.headersSent) response.send({error:'Unable to sync your post. Please refresh after saving your work.'});
      }
    });
}

var pongOnPostSubmit = function (userID, activeKey, post) {
  touchEditor(userID, activeKey).isEditorOpen = false;
  pongAllClients(userID, activeKey, post);
}

// Measurements are numeric hints, never part of the editor HTML contract.
// Mark every write, even when an old or custom client omits all measurements.
// Only records that predate this format get the legacy image policy.
const maxImageSizes = 4096;
function imageSize(value) {
  return pool.validImageSize(value)
    ? {width:value.width, height:value.height} : null;
}

function newContent(body, sizes) {
  return {body, imageRevision:randomBytes(16).toString('hex'),
    imageSizes:Array.isArray(sizes) ? sizes.slice(0,maxImageSizes).map(imageSize) : []};
}

function readContent(post) {
  if (typeof post === 'string') post = {body:post}; // legacy bio
  if (post?.imageRevision) return {body:post.body, imageRevision:post.imageRevision, imageSizes:post.imageSizes};
  const body = typeof post?.body === 'string' ? post.body : '';
  return {body, legacyImages:true, imageRevision:createHash('sha256').update(body).digest('hex')};
}

function validPostFields(data) {
  return typeof data.tags === 'string' && typeof data.title === 'string' &&
    (data.url === undefined || typeof data.url === 'string');
}

// new/edit/delete (current) post
app.post('/postPost', function(req, res) {
  var errMsg = "your post was not successfully saved<br><br>";
  if (!req.body || !validEditorKey(req.body.key) ||
      (req.body.remove !== undefined && typeof req.body.remove !== 'boolean') ||
      (req.body.asDraft !== undefined && typeof req.body.asDraft !== 'boolean')) {
    return sendError(req, res, errMsg+"malformed request 119");
  }
  //
  readCurrentUser(req, res, errMsg, {list:['posts','username','customURLs','drafts']}, function (user) {
    var userID = user._id;

    var tmrw = pool.getCurDate(-1);
    if (!req.body.remove && typeof req.body.body !== 'string') return sendError(req, res, errMsg+'malformed request 119');
    const content = newContent(req.body.body, req.body.imageSizes);

    //remove pending post, do not replace
    if (req.body.remove || (content.body === "" && !req.body.tags && !req.body.title)) {

      if (user.drafts && user.drafts[0]) {
        writeToUser(req, res, errMsg, {_id:userID, drafts:[]}, function () {
          pongOnPostSubmit(userID, req.body.key, false);
          return res.send({error:false, body:"", tags:{}, title:""});
        });

      } else {
        deletePost(req, res, errMsg, user, tmrw, function () {
          pongOnPostSubmit(userID, req.body.key, false);
          return res.send({error:false, body:"", tags:{}, title:""});
        });
      }
    } else {
      if (!validPostFields(req.body)) return sendError(req, res, errMsg+'malformed request 119');
      var tags = parseInboundTags(req.body.tags);
      if (typeof tags === 'string') {return sendError(req, res, errMsg+tags);}
      var title = validatePostTitle(req.body.title);
      if (title.error) {return sendError(req, res, errMsg+title.error);}
      //
      if (!req.body.asDraft) {
        var urlVal = validatePostURL(user, tmrw, req.body.url);
        if (urlVal.error) {return sendError(req, res, errMsg+urlVal.error);}
        if (urlVal.deny) {return res.send(urlVal);}
        var url = urlVal.url;
        user = urlVal.user;
      }
      //
      if (req.body.asDraft) {
        const drafts = [{...content, tags, title, url}];
        const saved = function () {
          pongOnPostSubmit(userID, req.body.key, {...drafts[0], draft:true});
          return res.send({error:false, ...drafts[0]});
        };
        if (user.posts[tmrw]) return deletePost(req, res, errMsg, user, tmrw, saved, drafts);
        writeToUser(req, res, errMsg, {_id:userID, drafts}, saved);
      } else {
        const existing = user.posts[tmrw] && user.posts[tmrw][0];
        const oldURL = existing && existing.url;
        updateUserPost(req, res, errMsg, content, tags, title, url, userID, user, tmrw, function () {
          const path = 'posts.'+tmrw;
          const expected = {};
          const update = {$set:{drafts:[]}};
          if (existing) {
            expected[path+'.0.post_id'] = existing.post_id;
            for (const key of ['body','imageRevision','imageSizes','tags','title','url']) update.$set[path+'.0.'+key] = existing[key];
          } else {
            expected[path] = {$exists:false};
            update.$set[path] = user.posts[tmrw];
            update.$push = {postListPending:{date:tmrw, num:0}};
          }
          if (oldURL && oldURL !== url && /^[a-zA-Z0-9_-]+$/.test(oldURL)) update.$unset = {['customURLs.'+oldURL]:''};
          if (url && url !== oldURL) update.$set['customURLs.'+url] = {date:tmrw};
          dbUpdateByID(req, res, errMsg, 'users', userID, update, function () {
            pongOnPostSubmit(userID, req.body.key, {...content, tags:tags, title:title, url:url});
            return res.send({error:false, ...content, tags:tags, title:title, url:url});
          }, expected);
        });
      }
    }
  });
});

// new/edit/delete a pending edit to an old post, also handles bios
app.post('/editOldPost', function (req, res) {
  var errMsg = "the post was not successfully edited<br><br>";
  if (typeof req.body?.post_id !== 'string' || typeof req.body.date !== 'string') {return sendError(req, res, errMsg+"malformed request 154");}
  if (req.body.post_id !== "bio" && req.body.date > pool.getCurDate()) {return sendError(req, res, errMsg+"you would seek to edit your future? fool!");}
  idScreen(req, res, errMsg, function (userID) {
    // pending updates MUST be fresh when we add to it, else all goes to shit
    checkForUserUpdates(req, res, errMsg, userID, function () {
      readCurrentUser(req, res, errMsg, {list:['posts', 'pendingUpdates', 'bio', 'customURLs', 'username', 'iconURI']}, function (user) {
        // before changing anything, verify the postID corresponds with the date
        var date = req.body.date;
        const isBio = date === "bio" && req.body.post_id === "bio";
        if (isBio || (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && user.posts[date] && user.posts[date][0].post_id === req.body.post_id)) {
          const changes = {_id:user._id};
          const expected = isBio ? {} : {['posts.'+date+'.0.post_id']:req.body.post_id};

          if (typeof req.body.text !== 'string') return sendError(req, res, errMsg+'malformed request 154');
          const content = newContent(req.body.text, req.body.imageSizes);

          // are we deleting a pending edit?
          if (content.body === "") {
            if (user.pendingUpdates && user.pendingUpdates.updates && user.pendingUpdates.updates[date]) {
              delete user.pendingUpdates.updates[date];
              writeToUser(req, res, errMsg, {_id:user._id, pendingUpdates:user.pendingUpdates}, function () {
                return res.send({error:false, body:"", tags:{}, title:"", url:"",});
              });
            } else {return sendError(req, res, errMsg+"edit not found");}
          } else {
            // no, it's a new edit or an edit edit

            var today = pool.getCurDate();
            if (!user.pendingUpdates) {user.pendingUpdates = {updates:{}, lastUpdatedOn:today};}
            if (!user.pendingUpdates.updates) {user.pendingUpdates.updates = {};}
            if (!user.pendingUpdates.lastUpdatedOn) {user.pendingUpdates.lastUpdatedOn = today;}

            // is it a bio?
            if (req.body.post_id === "bio") {
              var tags = {};
              var title = "";
              var url = "";
            } else {
              // no, it's a post
              if (!validPostFields(req.body)) return sendError(req, res, errMsg+'malformed request 154');
              var tags = parseInboundTags(req.body.tags);
              if (typeof tags === 'string') {return sendError(req, res, errMsg+tags);}
              var title = validatePostTitle(req.body.title);
              if (title.error) {return sendError(req, res, errMsg+title.error);}
              //
              var urlVal = validatePostURL(user, date, req.body.url);
              if (urlVal.error) {return sendError(req, res, errMsg+urlVal.error);}
              if (urlVal.deny) {return res.send(urlVal);}
              var url = urlVal.url;
              user = urlVal.user;
              // on a new post, the following happens as part of updating the rest of the post,
              // here, the post goes into pendingUpdates, so we need to do it separately right away
              changes['posts.'+date+'.0.url'] = url;
              if (user.customURLs) changes.customURLs = user.customURLs;
              if (req.body.onlyTheUrlHasBeenChanged) {
                return writeToUser(req, res, errMsg, changes, function () {
                  return res.send({error:false, body:"", onlyTheUrlHasBeenChanged:true, url:url, date:date});
                }, expected);
              }
            }
            //
            if (req.body.post_id === "bio") {
              var newPost = content;
            } else {
              var newPost = [{
                ...content,
                tags: tags,
                title: title,
                url: url,
                post_id: req.body.post_id,
                edited: true,
              }];
            }
            user.pendingUpdates.updates[date] = newPost;
            changes.pendingUpdates = user.pendingUpdates;
            writeToUser(req, res, errMsg, changes, function () {
              return res.send({error:false, date, ...content, tags:tags, title:title, url:url});
            }, expected);
          }
        } else {
          return sendError(req, res, errMsg+"postID and date miscoresponce");
        }
      });
    });
  });
});

//
// Match the post identity in the same write that changes visibility. Never
// replace a snapshot of posts that may have been edited since the read.
function savePrivacy(req, res, userID, posts, makePrivate) {
  const changes = {_id:userID};
  const expected = {};
  for (const post of posts) {
    const path = 'posts.'+post.date+'.0.';
    expected[path+'post_id'] = post.post_id;
    changes[path+'private'] = makePrivate;
  }
  writeToUser(req, res, 'unable to update post privacy', changes, function () {
    for (const post of posts) clearPostFromCache(post.date, userID);
    res.send({error:false});
  }, expected);
}

app.post('/makePostPrivate', function (req, res) {
  const post = req.body.postData;
  if (!post || typeof post.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(post.date) ||
      typeof post.post_id !== 'string' || !post.post_id || typeof post.private !== 'boolean') {
    return res.send({error:'invalid post privacy request'});
  }
  idScreen(req, res, 'unable to update post privacy', function (userID) {
    savePrivacy(req, res, userID, [post], post.private);
  });
});

app.post('/makeAllPostsPrivate', function (req, res) {
  const {makePublic = false} = req.body;
  if (typeof makePublic !== 'boolean') return res.send({error:'invalid post privacy request'});
  readCurrentUser(req, res, 'unable to update post privacy', {list:['posts']}, function (user) {
    const posts = Object.entries(user.posts).map(([date, entries]) => ({date, post_id:entries[0].post_id}));
    if (!posts.length) return res.send({error:false});
    savePrivacy(req, res, user._id, posts, !makePublic);
  });
});

// delete an already posted(non pending) post, also bio
app.post('/deleteOldPost', function (req, res) {
  var errMsg = "the post was not successfully deleted<br><br>";
  if (!req.body.post_id || !req.body.date) {return sendError(req, res, errMsg+"malformed request 813");}
  readCurrentUser(req, res, errMsg, {list:['posts']}, function (user) {
    if (req.body.date === "bio" && req.body.post_id === "bio") {
      writeToUser(req, res, errMsg, {_id:user._id, bio:""}, function () { return res.send({error: false}); });
    } else {
      // before changing anything, verify the postID corresponds with the date
      if (user.posts[req.body.date] && user.posts[req.body.date][0].post_id === req.body.post_id) {
        deletePost(req, res, errMsg, user, req.body.date, function () {
          return res.send({error:false});
        });
      } else {return sendError(req, res, errMsg+"postID and date miscoresponce");}
    }
  });
});

// add/remove to/from bookmarks
app.post('/bookmarks', function(req, res) {
  var errMsg = "bookmark list not successfully updated<br><br>";
  if (!req.body || !req.body.author_id || !req.body.date) {return sendError(req, res, errMsg+"malformed request 644");}
  if (req.body.date > pool.getCurDate()) {return sendError(req, res, errMsg+"pretty sneaky sis");}
  readCurrentUser(req, res, errMsg, {list:['bookmarks']}, function (user) {
    if (!user.bookmarks || user.bookmarks.length === undefined) {user.bookmarks = [];}
    var found = false;
    for (var i = 0; i < user.bookmarks.length; i++) {
      if (String(user.bookmarks[i].author_id) === String(req.body.author_id) && user.bookmarks[i].date === req.body.date) {
        found = true;
        if (req.body.remove) {
          user.bookmarks.splice(i, 1);
          i--;
        }
      }
    }
    if (!found && !req.body.remove) {
      user.bookmarks.push({
        author_id: getObjId(req.body.author_id),
        date: req.body.date
      });
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// save/unsave tags
app.post('/saveTag', function(req, res) {
  var errMsg = "tag not successfully saved<br><br>";
  if (!req.body || !req.body.tag || typeof(req.body.tag) !== "string") {return sendError(req, res, errMsg+"malformed request 552");}
  readCurrentUser(req, res, errMsg, {list:['savedTags']}, function (user) {
    if (!user.savedTags || user.savedTags.length === undefined) {user.savedTags = [];}
    var found = false;
    for (var i = 0; i < user.savedTags.length; i++) {
      if (user.savedTags[i] === req.body.tag) {
        found = true;
        if (req.body.remove) {
          user.savedTags.splice(i, 1);
          i--;
        }
      }
    }
    if (!found && !req.body.remove) {
      user.savedTags.push(req.body.tag);
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// mute/unmute users
app.post('/mute', function(req, res) {
  var errMsg = "mute status not successfully saved<br><br>";
  if (!req.body || !req.body.userID) {return sendError(req, res, errMsg+"malformed request 553");}
  readCurrentUser(req, res, errMsg, {list:['muted']}, function (user) {
    if (!user.muted) {user.muted = {};}
    if (req.body.muting) {
      user.muted[req.body.userID] = true;
    } else {                            //unmute
      delete user.muted[req.body.userID];
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// follow/unfollow
app.post('/follow', function(req, res) {
  var errMsg = "following list not successfully updated<br><br>";
  if (!req.body || !req.body.id) {return sendError(req, res, errMsg+"malformed request 283");}
  readCurrentUser(req, res, errMsg, {list:['following']}, function (user) {
    // make sure they even have a following array
    if (!user.following || user.following.length === undefined) {user.following = [];}
    if (req.body.remove) {
      for (var i = 0; i < user.following.length; i++) {
        if (String(user.following[i]) === String(req.body.id)) {
          user.following.splice(i, 1);
          i--;
        }
      }
    } else {
      user.following.push(getObjId(req.body.id));
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// new/edit/delete message
app.post('/inbox', function(req, res) {
  var errMsg = "your message has not been successfully sent/saved<br><br>";
  // the incoming text is encrypted, so we can not cleanse it
  if (typeof req.body?.recipient !== 'string' || !ObjectId.isValid(req.body.recipient) ||
      typeof req.body.encSenderText !== 'string' || typeof req.body.encRecText !== 'string' ||
      (req.body.remove !== undefined && typeof req.body.remove !== 'boolean')) {
    return sendError(req, res, errMsg+"malformed request");
  }
  if (String(req.body.recipient) === String(req.session.user._id)) {return sendError(req, res, errMsg+"you want to message yourself??? freak.");}

  // make both sender and recipient DB calls first
  readCurrentUser(req, res, errMsg, {list:['inbox', 'username', 'keyPublic', 'iconURI']}, function (sender) {
    if (!sender.keyPublic) {return sendError(req, res, errMsg+"missing sender key<br><br>"+sender.keyPublic);}

    readUser(req, res, errMsg, String(req.body.recipient), {list:['inbox', 'username', 'keyPublic', 'iconURI',]}, function(recipient) {
      if (!recipient) {return sendError(req, res, errMsg+"recipient not found");}
      //
      if (!recipient.keyPublic) {return sendError(req, res, errMsg+"missing recipient key<br><br>"+recipient.keyPublic);}
      var tmrw = pool.getCurDate(-1);
      var overwrite = false;
      var noReKey = true;
      // update the sender's end first
      var inboxTemplate = genInboxTemplate();
      checkObjForProp(sender, 'inbox', inboxTemplate);
      //
      var recipientPic = getUserPic(recipient);
      // if the sender does not already have a thread w/ the recipient, create one

      if (checkObjForProp(sender.inbox.threads, recipient._id, {name:recipient.username, unread:false, image:recipientPic, thread:[], key:recipient.keyPublic})) {
        // and create the corresponding refference on the list
        sender.inbox.list.push(recipient._id);
      } else {
        // there is an extant thread, so
        // is either person blocking the other?
        if (sender.inbox.threads[recipient._id].blocking || sender.inbox.threads[recipient._id].blocked) {
          return sendError(req, res, errMsg+"this message is not allowed");
        }
        // check/update the key
        if (!sender.inbox.threads[recipient._id].key || sender.inbox.threads[recipient._id].key !== recipient.keyPublic) {
          // key is OLD AND BAD, head back to FE w/ new Key to re-encrypt
          noReKey = false;
          sender.inbox.threads[recipient._id].key = recipient.keyPublic;
          writeToUser(req, res, errMsg, sender, function () {
            return res.send({error:false, reKey:recipient.keyPublic});
          });
        } else {
          // check the last two items, overwrite if there is already a pending message
          if (checkLastTwoForPending(sender.inbox.threads[recipient._id].thread, req.body.remove, req.body.encSenderText, tmrw, false)) {
            overwrite = true;
            removeListRefIfRemovingOnlyMessage(sender.inbox, recipient._id, req.body.remove, tmrw);
          }
          // check that there is a ref on the list, (an extant thread does not nec. imply this)
          if (!req.body.remove) {
            var foundMatch = false;
            for (var i = 0; i < sender.inbox.list.length; i++) {
              if (String(sender.inbox.list[i]) === String(recipient._id)) {
                foundMatch = true;
                break;
              }
            }
            if (!foundMatch) {sender.inbox.list.push(recipient._id);}
          }
          // check/update the thread "name"
          if (!sender.inbox.threads[recipient._id].name || sender.inbox.threads[recipient._id].name !== recipient.username) {
            sender.inbox.threads[recipient._id].name = recipient.username;
          }
          // check/update pic
          if (!sender.inbox.threads[recipient._id].image || sender.inbox.threads[recipient._id].image !== recipientPic) {
            sender.inbox.threads[recipient._id].image = recipientPic;
          }
        }
      }
      if (!overwrite) { //no message to overwrite, so push new message
        sender.inbox.threads[recipient._id].thread.push({
          inbound: false,
          date: tmrw,
          mediaVersion: 1, body: req.body.encSenderText,
        });
      }

      if (noReKey) {
        // AND AGAIN: now update the symetric data on the recipient's side
        if (!checkObjForProp(recipient, 'inbox', inboxTemplate)) {
          bumpThreadList(recipient.inbox);
        }

        var senderPic = getUserPic(sender);
        if (typeof senderPic !== 'string') {senderPic = "";}
        // if the recipient does not already have a thread w/ the sender, create one
        if (!checkObjForProp(recipient.inbox.threads, sender._id, {name:sender.username, unread:false, image:senderPic, thread:[], key:sender.keyPublic})) {
          // there is an extant thread, so
          // is either person blocking the other?
          if (recipient.inbox.threads[sender._id].blocking || recipient.inbox.threads[sender._id].blocked) {
            return sendError(req, res, errMsg+"this message is not allowed");
          }
          // check the last two items, overwrite if there is already a pending message
          if (checkLastTwoForPending(recipient.inbox.threads[sender._id].thread, req.body.remove, req.body.encRecText, tmrw, true)) {
            overwrite = true;
            // if deleting a message, then remove the listing in 'pending'
            if (req.body.remove) {
              delete recipient.inbox.pending[sender._id];
            }
          }
          // check/update the key
          if (!recipient.inbox.threads[sender._id].key || recipient.inbox.threads[sender._id].key !== sender.keyPublic) {
            recipient.inbox.threads[sender._id].key = sender.keyPublic;
          }
          // check/update the thread "name"
          if (!recipient.inbox.threads[sender._id].name || recipient.inbox.threads[sender._id].name !== sender.username) {
            recipient.inbox.threads[sender._id].name = sender.username;
          }
          // check/update pic
          if (!recipient.inbox.threads[sender._id].image || recipient.inbox.threads[sender._id].image !== senderPic) {
            recipient.inbox.threads[sender._id].image = senderPic;
          }
        }
        if (!overwrite) { //no message to overwrite, so push new message
          recipient.inbox.threads[sender._id].thread.push({
            inbound: true,
            date: tmrw,
            mediaVersion: 1, body: req.body.encRecText,
          });
          // add to the 'pending' collection
          recipient.inbox.pending[sender._id] = true;
        }
        writeToUser(req, res, errMsg, sender, function () {
          writeToUser(req, res, errMsg, recipient, function () {
            return res.send({error:false, reKey:false});
          });
        });
      }
    });
  });
});

// get inbox
app.post('/getInbox', function (req,res) {
  var errMsg = "unable to retrieve message data<br><br>";
  readCurrentUser(req, res, errMsg, {list:['inbox']}, function (user) {
    var threads = [];
    if (user.inbox) {
      var bump = bumpThreadList(user.inbox);
      if (bump) {
        writeToUser(req, null, errMsg, user);
      }
      var list = user.inbox.list;
      //reverse thread order so as to send a list ordered newest to oldest
      for (var i = list.length-1; i > -1; i--) {
        if (user.inbox.threads[list[i]] && user.inbox.threads[list[i]].thread && user.inbox.threads[list[i]].thread.length !== undefined) {
          //check the last two messages of each thread, see if they are allowed
          var x = checkLastTwoMessages(user.inbox.threads[list[i]].thread, pool.getCurDate(-1), true);
          if (x !== false) {user.inbox.threads[list[i]].thread.splice(x, 1);}
          // add in the authorID for the FE
          user.inbox.threads[list[i]]._id = list[i];
          // all threads are locked until unlocked on the FE
          user.inbox.threads[list[i]].locked = true;
          threads.push(user.inbox.threads[list[i]]);
        }
      }
      res.send({error: false, threads:threads});
    } else {
      res.send({error: false, threads:threads});
    }
  });
});

// block/unblock a user from messaging you
app.post('/block', function(req, res) {
  var errMsg = "block/unblock error<br><br>"
  if (!req.body || !req.body.blockeeID) {return sendError(req, res, errMsg+"malformed request");}
  readCurrentUser(req, res, errMsg, {list:['inbox']}, function (blocker) {
    readUser(req, res, errMsg, req.body.blockeeID, {list:['inbox',]}, function(blockee) {
      if (!blockee) {return sendError(req, res, errMsg+"user not found, blockee");}
      var inboxTemplate = {name:'', unread:false, image:'', thread:[], key:''}
      if (!blocker.inbox) {blocker.inbox = genInboxTemplate();}
      if (!blockee.inbox) {blockee.inbox = genInboxTemplate();}
      if (!blocker.inbox.threads) {blocker.inbox.threads = {};}
      if (!blockee.inbox.threads) {blockee.inbox.threads = {};}
      if (!blocker.inbox.threads[blockee._id]) {blocker.inbox.threads[blockee._id] = inboxTemplate}
      if (!blockee.inbox.threads[blocker._id]) {blockee.inbox.threads[blocker._id] = inboxTemplate}
      if (req.body.blocking === true) {
        blocker.inbox.threads[blockee._id].blocking = true;
        blockee.inbox.threads[blocker._id].blocked = true;
        // delete pending message from recipient (if one exists)
        var tmrw = pool.getCurDate(-1);
        if (checkLastTwoForPending(blocker.inbox.threads[blockee._id].thread, true, "", tmrw, false)) {
          removeListRefIfRemovingOnlyMessage(blocker.inbox, blockee._id, true, tmrw);
        }
        if (checkLastTwoForPending(blockee.inbox.threads[blocker._id].thread, true, "", tmrw, true)) {
          if (blockee.inbox.pending[blocker._id]) {delete blockee.inbox.pending[blocker._id];}
        }
      } else {          // unblocking
        blocker.inbox.threads[blockee._id].blocking = false;
        blockee.inbox.threads[blocker._id].blocked = false;
      }
      writeToUser(req, res, errMsg, blocker, function () {
        writeToUser(req, res, errMsg, blockee, function () {
          return res.send({error: false});
        });
      });
    });
  });
});

app.post('/image-settings', function(req, res) {
  const err = 'settings not successfully updated';
  if (!pool.validImagePreferences(req.body)) return sendError(req, res, err);
  const {megapixels} = req.body;
  idScreen(req, res, err, userID => {
    dbUpdateByID(req, res, err, 'users', userID,
      {$set:{'settings.imagePreferences':{megapixels}}},
      () => res.send({error:false}));
  });
});

// Compare the server-issued revision and the previous size, never markup.
async function measurePreview(userID, {preview,date,index,imageRevision}, size) {
  let path;
  if (preview === 'draft') path = 'drafts.0';
  else if (preview === 'scheduled') path = 'posts.'+pool.getCurDate(-1)+'.0';
  else if (preview === 'bio') path = 'pendingUpdates.updates.bio';
  else if (preview === 'edit' && pool.isStringValidDate(date) && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    path = 'pendingUpdates.updates.'+date+'.0';
  } else return;
  const field = path+'.imageSizes.'+index;
  await db.collection('users').updateOne({
    _id:new ObjectId(userID), [path+'.imageRevision']:imageRevision, [field]:{$type:'null'}
  }, {$set:{[field]:size}});
}

app.post('/image-discrepancy', async function(req, res, next) {
  if (!req.session?.user) return res.sendStatus(401);
  const {post_id, index, imageRevision} = req.body || {};
  const size = imageSize(req.body);
  if (!size || !Number.isSafeInteger(index) || index < 0 || index >= maxImageSizes ||
      typeof imageRevision !== 'string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(imageRevision)) return res.sendStatus(400);
  try {
    if (req.body.preview) {
      await measurePreview(req.session.user._id,req.body,size);
      return res.sendStatus(204);
    }
    if (typeof post_id !== 'string' || post_id.length > 32) return res.sendStatus(400);
    const ref = await db.collection('posts').findOne({_id:post_id});
    if (!ref?.authorID || ref.date > pool.getCurDate()) return res.sendStatus(204);
    const path = 'posts.'+ref.date;
    const author = await db.collection('users').findOne({_id:ref.authorID}, {projection:{[path]:1}});
    const post = author?.posts?.[ref.date]?.[0];
    if (!post || post.private || post.post_id !== post_id) return res.sendStatus(204);
    const current = readContent(post);
    if (current.imageRevision !== imageRevision ||
        (!current.legacyImages && index >= current.imageSizes.length)) return res.sendStatus(204);
    const previous = ref.imageReports?.[index];
    const known = previous?.imageRevision === imageRevision ? previous : current.imageSizes?.[index];
    const seen = imageSize(req.body.previous);
    if (seen?.width === known?.width && seen?.height === known?.height) {
      const field = 'imageReports.'+index;
      await db.collection('posts').updateOne(
        {_id:post_id, [field]:previous || {$exists:false}},
        {$set:{[field]:{imageRevision,...size}}});
    }
    res.sendStatus(204);
  } catch (error) { next(error); }
});

async function sendPosts(res, data) {
  const ids = data.posts?.filter(post => !post.private && (post.legacyImages || post.imageSizes?.length))
    .map(post => post.post_id);
  if (ids?.length) {
    try {
      const refs = await db.collection('posts').find({_id:{$in:ids}, imageReports:{$exists:true}},
        {projection:{imageReports:1}}).toArray();
      const reports = new Map(refs.map(ref => [ref._id,ref.imageReports]));
      data.posts = data.posts.map(post => {
        const observations = reports.get(post.post_id);
        if (!observations || !post.body || post.private) return post;
        const imageSizes = [...(post.imageSizes || [])];
        for (const [index, observed] of Object.entries(observations)) {
          if (observed.imageRevision === post.imageRevision) imageSizes[index] = imageSize(observed);
        }
        return {...post,imageSizes};
      });
    } catch (error) {
      console.error('Image metadata unavailable',error.message);
    }
  }
  return res.send(data);
}

// toggle collapsed status of posts
app.post('/collapse', function(req, res) {
  var errMsg = "collapsed property error<br><br>";
  if (!req.body.id) {return sendError(req, res, errMsg+"malformed request 501");}
  readCurrentUser(req, res, errMsg, {list:['collapsed']}, function (user) {
    if (!user.collapsed || user.collapsed.length === undefined) {user.collapsed = []}
    if (req.body.collapse) {
      // limit to 50, delete olest, FIFO
      if (user.collapsed.length > 50) {
        user.collapsed.splice(0,1);
      }
      user.collapsed.push(req.body.id);
    } else {
      for (var i = 0; i < user.collapsed.length; i++) {
        if (user.collapsed[i] === req.body.id) {
          user.collapsed.splice(i,1);
          i--;
        }
      }
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// toggle unread status of threads
app.post('/unread', function(req, res) {
  var errMsg = "unread property error<br><br>";
  if (!req.body._id || typeof req.body.bool === 'undefined') {return sendError(req, res, errMsg+"malformed request");}
  readCurrentUser(req, res, errMsg, {list:['inbox']}, function (user) {
    if (!user.inbox) {user.inbox = genInboxTemplate();}
    if (!user.inbox.threads) {user.inbox.threads = {};}
    if (!user.inbox.threads[req.body._id]) {return sendError(req, res, errMsg+ "thread not found");}
    user.inbox.threads[req.body._id].unread = req.body.bool;
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// change user picture URL
app.post('/changePic', function(req, res) {
  var errMsg = "error updating user image<br><br>";
  if (!req.body || req.body.url === undefined || typeof req.body.url !== "string") {return sendError(req, res, errMsg+"malformed request 7227");}
  idScreen(req, res, errMsg, function (userID) {
    checkForUserUpdates(req, res, errMsg, userID, function () {
      readCurrentUser(req, res, errMsg, {list:['iconURI', 'pendingUpdates']}, function (user) {
        //
        if (req.body.url === "" && !req.body.pending) {   // we're removing the non-pending image, not replacing, do it now
          user.iconURI = "";
          writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
        } else {
          var today = pool.getCurDate();
          if (!user.pendingUpdates) {user.pendingUpdates = {updates:{}, lastUpdatedOn:today};}
          if (!user.pendingUpdates.updates) {user.pendingUpdates.updates = {};}
          if (!user.pendingUpdates.lastUpdatedOn) {user.pendingUpdates.lastUpdatedOn = today;}
          //
          if (req.body.url === "") {
            delete user.pendingUpdates.updates.iconURI;
            writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
          } else {
            const url = pool.webURL(req.body.url);
            if (!url) return sendError(req, res, errMsg+'the url for image 1 seems to be invalid');
            user.pendingUpdates.updates.iconURI = url;
            writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
          }
        }
      });
    });
  });
});

// Other requests (including image preferences) can finish between a
// settings read and write. Update only the individual fields this form owns.
app.post('/saveAppearance', function(req, res) {
  const err = "appearance settings not successfully updated<br><br>";
  idScreen(req, res, err, userID => {
    const changes = {_id:userID};
    for (const key of ['postBackground','text','linkText','background']) {
      const color = req.body.colors?.[key];
      if (typeof color === 'string') changes['settings.colors.'+key] = color;
    }
    for (const key of ['preset','font-family','font-size','line-height','letter-spacing','max-width']) {
      if (req.body[key] && typeof req.body[key] === 'string') changes['settings.'+key] = req.body[key];
    }
    writeToUser(req, res, err, changes, () => res.send({error:false}));
  });
});

// flip a boolean setting
// "settings" also holds security records (recovery, dateOfPreviousNameChange),
// so these routes must never be handed an arbitrary key. compared against true
// so that inherited props ("constructor", "__proto__") do not pass
var toggleableSettings = {
  includeTaggedPosts: true,
  sortOldestPostsAtTop: true,
  autoSaveTagsOnUse: true,
  doNotResizeEditor: true,
  newPostsToTheLeft: true,
  showAllEditorButtons: true,
  isUsingHtmlEditorMode: true,
};
var reminderSettings = {
  knowsAboutSelectiveQuoting: true,
  notifiedAboutCookie: true,
};

app.post('/toggleSetting', function(req, res) {
  var errMsg = "settings not successfully updated<br><br>";
  if (!req.body.setting) {return sendError(req, res, errMsg+"malformed request");}
  if (toggleableSettings[req.body.setting] !== true) {return sendError(req, res, errMsg+"not a toggleable setting");}
  readCurrentUser(req, res, errMsg, {list:['settings']}, function (user) {
    const setting = req.body.setting;
    writeToUser(req, res, errMsg, {_id:user._id, ['settings.'+setting]:!user.settings[setting]},
      () => res.send({error:false}));
  });
});

// flip setting to allow search engines to index a user's profile
app.post('/toggleAllowIndexing', function(req, res) {
  var errMsg = "'allowIndexing' setting not successfully updated<br><br>";
  readCurrentUser(req, res, errMsg, {list:['allowIndexing']}, function (user) {
    if (user.allowIndexing) {
      user.allowIndexing = false;
    } else {
      user.allowIndexing = true;
    }
    writeToUser(req, res, errMsg, user, function () { return res.send({error: false}); });
  });
});

// set number of posts rendered on each page for paginated streams
app.post('/setPostsPerPage', function(req, res) {
  var errMsg = "PostsPerPage setting not successfully updated<br><br>";
  if (!req.body || !req.body.number || !Number.isInteger(req.body.number) || req.body.number < 1) {return sendError(req, res, errMsg+"malformed request");}
  idScreen(req, res, errMsg, userID => {
    const limit = Math.min(req.body.number, maxPostsPerPage);
    writeToUser(req, res, errMsg, {_id:userID, 'settings.postsPerPage':limit},
      () => res.send({error:false}));
  });
});

// set a date on which the user will be re-notified of something
app.post('/setReminder', function(req, res) {
  var errMsg = "reminder not successfully set<br><br>";
  if (!req.body || !req.body.setting || req.body.days === undefined || !Number.isInteger(req.body.days) || req.body.days < 0) {return sendError(req, res, errMsg+"malformed request 993");}
  if (reminderSettings[req.body.setting] !== true) {return sendError(req, res, errMsg+"not a reminder setting");}
  idScreen(req, res, errMsg, userID => {
    const date = pool.getCurDate(-req.body.days);
    writeToUser(req, res, errMsg, {_id:userID, ['settings.'+req.body.setting]:date},
      () => res.send({error:false}));
  });
});

// Fixed windows expire in insertion order. At capacity, share a bounded
// set of overflow counters instead of dropping active limits.
const rateBuckets = new Map();
const rateWindow = 15 * 60 * 1000;
function rateKey(key) {
  if (rateBuckets.size < 20000 || rateBuckets.has(key)) return key;
  return 'overflow-' + createHash('sha256').update(key).digest().readUInt16BE() % 1024;
}
function rateLimited(key, max) {
  const bucket = rateBuckets.get(rateKey(key));
  return bucket && Date.now() < bucket.resetAt && bucket.count >= max;
}
function recordAttempt(key) {
  key = rateKey(key);
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (bucket && now < bucket.resetAt) bucket.count++;
  else {
    rateBuckets.delete(key);
    rateBuckets.set(key, {count:1, resetAt:now + rateWindow});
  }
}

// Also clean up accounts that never make another request.
setInterval(function () {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt > now) break;
    rateBuckets.delete(key);
  }
  for (const id of Object.keys(sessions)) {
    clearGarbageAndCountEditors(id);
    if (!Object.keys(sessions[id]).length) delete sessions[id];
  }
}, 60000).unref();

var tooMany = "too many attempts, lay off for a bit";

app.post('/register', function(req, res) {
  var errMsg = 'user registration failure<br><br>'
  if (rateLimited('register-'+req.ip, 10)) {return res.send({error:tooMany});}
  recordAttempt('register-'+req.ip);
  var username = req.body.username;
  var password = req.body.password;
  var email = req.body.email;
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {return sendError(req, res, errMsg+err+"malformed request 7217");}
  if (email && typeof email !== 'string') {return sendError(req, res, errMsg+err+"malformed request 7217");}

  // validate
  var x = pool.userNameValidate(username);
  if (x) {return res.send({error:x});}
  var y = pool.passwordValidate(password);
  if (y) {return res.send({error:y});}
  //check if there is already a user w/ that name
  getUserIdFromName(req, res, errMsg, username, function (userID) {
    if (userID) {return res.send({error:"we're sorry<br>that username is<br><br>unavailable"});}
    //
    bcrypt.hash(password, 10, function(err, passHash) {
      if (err) {return sendError(req, res, errMsg+err);}
      bcrypt.hash(email, 10, function(err, emailHash) {
        if (err) {return sendError(req, res, errMsg+err);}
        //
        var newUserObject = createNewUserObject(username, passHash, emailHash);
        dbCreateOne(req, res, errMsg, 'users', newUserObject, function (newID) {
          // the id is only created when the new db listing is created, so things that need the id have to happen after that
          newID = getObjId(newID);
          createUserUrl(req, res, errMsg, username, newID, function (resp) {
            var setValue = {
              following: [
                getObjId("5a0ea8429adb2100146f7568"),     //staff
                newID,                                    //self
              ],
              _id: newID,
            };
            writeToUser(req, res, errMsg, setValue, function () {
              incrementStat("signUps");
              // "sign in" the user
              startSession(req, newID);
              return res.send({error:false, needKeys:true, newUser: true,
                message: `welcome to schlaugh!<br><br>i'll be your staff. Can i get you started with something to drink?<br><br>this thing you're reading right now is a private message. Like everything else on schlaugh, messages are only sent at the schlaupdate. So don't sweat hitting that "save message" button! If you change your mind you have until the end of the day to edit it<br><br>please don't hesitate to ask any questions, that's what i'm here for. if anything at all is even slightly confusing to you, you're doing me a huge favor by letting me know so that i can fix it for everyone else too. You can find the site FAQ <a href="https://www.schlaugh.com/~">here</a><br><br>may i ask what brought you here today? How did you hear about schlaugh?<br><br>i'd prefer you communicate by messaging me right here, but if need be, you can also reach me at "staff@schlaugh.com"<br><br>&lt;3`,
              });
            });
          });
        });
      });
    });
  });
});
var createNewUserObject = function (username, passHash, emailHash) {
  var today = pool.getCurDate();
  var object = {
    username: username,
    password: passHash,
    email: emailHash,
    posts: {},
    postList: [],
    postListPending: [],
    postListUpdatedOn: today,
    inbox: {
      threads: {},
      list: [],
      updatedOn: today,
      pending: {},
    },
    following: [],
    accountCreatedOn: today,
    iconURI: snakeBank[Math.floor(Math.random() * (snakeBank.length))],
    settings: {},
    savedTags: ["@"+username, "milkshake"],
  }
  return object;
}

// log in (aslo password verify)
app.post('/login', function(req, res) {
  var errMsg = "login error<br><br>"
  if (!req.body.username || !req.body.password) {return sendError(req, res, errMsg+"malformed request 147")}
  var nope = "invalid username/password";
  // only FAILED attempts count, so unlocking your inbox repeatedly is not punished
  var ipKey = 'login-ip-'+req.ip;
  const nameKey = 'login-name-'+createHash('sha256').update(String(req.body.username).toLowerCase()).digest('hex');
  if (rateLimited(ipKey, 20) || rateLimited(nameKey, 10)) {return res.send({error:tooMany});}
  var failed = function () {
    recordAttempt(ipKey);
    recordAttempt(nameKey);
    return res.send({error:nope});
  }
  getUserIdFromName(req, res, errMsg, req.body.username, function (userID) {
    if (!userID) {return failed();}
    readUser(req, res, errMsg, userID, {list:['password','sessionVersion']}, function(user) {
      if (!user) {return failed();}
      // Match Password
      bcrypt.compare(req.body.password, user.password, function(err, isMatch) {
        if (err) {return sendError(req, res, errMsg+err);}
        else if (isMatch) {
          if (req.session.user && req.body.forDecryption) { // is there already a logged in user? (via cookie)
            // then this (should be)is a password check to unlock an inbox
            if (String(req.session.user._id) !== String(user._id)) {
              // valid username and pass, but for a different user than currently logged in
              startSession(req, user._id, user.sessionVersion);
              // switcheroo
              return res.send({switcheroo:true});
            } else {
              return res.send({error:false});
            }
          } else { // this is an actual login
            startSession(req, user._id, user.sessionVersion);
            if (!req.body.fromPopUp) {        // is this NOT a login from the popup prompt?
              incrementStat("logIns");
            }
            getPayload(req, res, function (payload) {
              if (!payload) {return sendError(req, res, errMsg+"failure to retrieve payload");}
              return res.send({error:false, payload:payload});
            });
          }
        } else {
          return failed();
        }
      });
    });
  });
});

app.get('/~apiKey', function(req, res) {
  var errMsg = "apiKey not successfully generated/set<br><br>";
  return sendError(req, res, errMsg);

  // readCurrentUser(req, res, errMsg, {list:['settings']}, function (user) {

    // user.settings[req.body.setting] = date;
    // writeToUser(req, res, errMsg, user, function () {
    // });

  //   var length = 32;
  //   var apiKey = randomBytes(length).toString('hex');
    
  //   return res.send({apiKey: apiKey});
  // });
});

// set mailbox encryption keys
app.post('/keys', function(req, res) {
  var errMsg = "error setting encryption keys<br>";
  if (!req.body.privKey || !req.body.pubKey) {return sendError(req, res, errMsg+"malformed request");}

  readCurrentUser(req, res, errMsg, {list:['inbox', 'keyPublic', 'keyPrivate']}, function (user) {

    // do not overwrite existing keys! (when we need to change keys, we clear them elsewhere)
    if (!user.keyPublic && !user.keyPrivate) {
      user.keyPublic = req.body.pubKey;
      user.keyPrivate = req.body.privKey;
    } else {
      // Never write a previously read key back when updating the welcome thread.
      if (!req.body.newUserMessage) {
        return getPayload(req, res, payload => res.send({error:false, payload}));
      }
      delete user.keyPublic;
      delete user.keyPrivate;
    }
    if (typeof req.body.newUserMessage === "string" && req.body.newUserMessage) {    // new user, send welcome message
      getUserIdFromName(req, res, errMsg, "staff", function (staffID) {
        if (!staffID) { sendError(req, res, errMsg+"staff account not found") }

        readUser(req, res, errMsg, staffID, {list:['keyPublic', 'iconURI',]}, function(staff) {
          var staffPic = staff.iconURI;
          if (typeof staffPic !== 'string') {staffPic = "";}
          user.inbox.threads[staffID] = {name:"staff", unread:true, image:staffPic, thread:[], key:staff.keyPublic};
          user.inbox.threads[staffID].thread.push({
            inbound: true,
            date: pool.getCurDate(),
            mediaVersion: 1, body: req.body.newUserMessage,
          });
          user.inbox.list.push(staffID);
          //
          writeToUser(req, res, errMsg, user, function () {
            getPayload(req, res, function (payload) {
              return res.send({error:false, payload:payload});
            });
          });
        });
      });
    } else {
      writeToUser(req, res, errMsg, user, function () {
        getPayload(req, res, function (payload) {
          return res.send({error:false, payload:payload});
        });
      });
    }
  });
});

// logout
app.post('/~logout', function(req, res) {
  req.session = null;
  res.send({error: false});
});

app.post('/~logoutAll', function(req, res) {
  if (!req.session.user) return res.send({error:'Please sign in again.'});
  revokeSessions(req, res, req.session.user._id, null, function () {
    req.session = null;
    res.send({error:false});
  });
});

// change user name
app.post('/changeUsername', function (req, res) {
  var errMsg = "username change error<br><br>";
  if (!req.body.password) {return sendError(req, res, errMsg+"malformed request");}
  var x = pool.userNameValidate(req.body.newName);
  if (x) {return res.send({error:x});}
  readCurrentUser(req, res, errMsg, {list:['settings', 'username', 'password']}, function (user) {
    bcrypt.compare(req.body.password, user.password, function (err, isMatch) {
      if (err) {return sendError(req, res, errMsg+err);}
      else if (!isMatch) {return res.send({error: false, noMatch:true});}
      if (user.settings && user.settings.dateOfPreviousNameChange === pool.getCurDate()) {
        return res.send({error:"seems you've already changed your name today...i think once a day is enough, try again tomorrow"});
      } else {
        delete user.password; // Used for verification only.
        getUserIdFromName(req, res, errMsg, req.body.newName, function (otherUserID) {
          if (otherUserID && String(otherUserID) !== String(user._id)) {return res.send({error: "we regret to inform you that this username is already taken"});}
          //
          var oldName = user.username.toLowerCase();
          user.username = req.body.newName;
          delete user.settings;
          user['settings.dateOfPreviousNameChange'] = pool.getCurDate();
          if (req.body.newName.toLowerCase() !== oldName) { // this check is in case they were only changing capitalization
            createUserUrl(req, res, errMsg, req.body.newName.toLowerCase(), user._id, function () {
              dbDeleteByID(req, res, errMsg, 'userUrls', oldName, function () {
                writeToUser(req, res, errMsg, user, function () {
                  res.send({error: false, name: req.body.newName});
                });
              });
            });
          } else {
            writeToUser(req, res, errMsg, user, function () {
              res.send({error: false, name: req.body.newName});
            });
          }
        });
      }
    });
  });
});

// verify hashed email
app.post('/verifyEmail', function (req, res) {
  var errMsg = "email verification error<br><br>";
  if (!req.body.email) {return sendError(req, res, errMsg+"malformed request");}
  readCurrentUser(req, res, errMsg, {list:['email']}, function (user) {
    if (!user.email) {res.send({error: false, match:false});}
    else {
      bcrypt.compare(req.body.email, user.email, function(err, isMatch){
        if (err) {return sendError(req, res, errMsg+err);}
        else if (isMatch) {
          res.send({error: false, match:true});
        } else {
          res.send({error: false, match:false});
        }
      });
    }
  });
});

// change user email
app.post('/changeEmail', function (req, res) {
  var errMsg = "email change error<br><br>";
  if (!req.body.email || !req.body.password) {return sendError(req, res, errMsg+"malformed request");}
  readCurrentUser(req, res, errMsg, {list:['email','password']}, function (user) {
    bcrypt.compare(req.body.password, user.password, function (err, isMatch) {
      if (err) {return sendError(req, res, errMsg+err);}
      else if (!isMatch) {return res.send({error: false, noMatch:true});}
      bcrypt.hash(req.body.email, 10, function(err, emailHash) {
        if (err) {return sendError(req, res, errMsg+err);}
        else {
          dbUpdateByID(req, res, errMsg, 'users', user._id, {$set:{email:emailHash}, $unset:{recoveryLinks:1}}, function () {
            return res.send({error: false, email: req.body.email});
          }, {password:user.password, email:user.email});
        }
      });
    });
  });
});

// change user password
app.post('/changePasswordStart', function (req, res) {
  var errMsg = "password change error1<br><br>";
  if (typeof req.body.oldPass !== 'string' || !req.body.oldPass ||
      typeof req.body.newPass !== 'string' || !req.body.newPass) {
    return res.send({error:"invalid password change request"});
  }

  readCurrentUser(req, res, errMsg, {list:['password','keyPublic','keyPrivate']}, function (user) {
    if (!user.keyPrivate || !user.keyPublic) {return sendError(req, res, "user has no keys???");}
    else {
      bcrypt.compare(req.body.oldPass, user.password, function(err, isMatch){
        if (err) {return sendError(req, res, err);}
        else if (!isMatch) {return res.send({error: false, noMatch:true});}
        else {
          var y = pool.passwordValidate(req.body.newPass);
          if (y) {return res.send({error:y});}
          else {
            return res.send({error: false, key:user.keyPrivate});
          }
        }
      });
    }
  });
});

// Change the passphrase on the existing private key. Leave all threads and the public key in place.
app.post('/changePasswordFin', function (req, res) {
  var errMsg = "password change error2<br><br>";
  if (req.body.newKeys || req.body.newThreads) {
    return res.send({error:"please refresh the page before changing your password"});
  }
  const {oldPass, newPass, newPrivateKey} = req.body;
  if (typeof oldPass !== 'string' || !oldPass || typeof newPass !== 'string' || !newPass ||
      typeof newPrivateKey !== 'string' || !newPrivateKey.startsWith('-----BEGIN PGP PRIVATE KEY BLOCK-----') ||
      !newPrivateKey.trimEnd().endsWith('-----END PGP PRIVATE KEY BLOCK-----')) {
    return res.send({error:"invalid password change request"});
  }

  readCurrentUser(req, res, errMsg, {list:['password','keyPrivate','keyPublic']}, function (user) {
    if (!user.keyPrivate || !user.keyPublic) return res.send({error:"missing inbox keys"});
    bcrypt.compare(req.body.oldPass, user.password, function (err, isMatch) {
      if (err) {return sendError(req, res, errMsg+err);}
      else if (!isMatch) {return res.send({error: false, noMatch:true});}
      var y = pool.passwordValidate(req.body.newPass);
      if (y) {return res.send({error:y});}
      else {
        bcrypt.hash(req.body.newPass, 10, function(err, passHash) {
          if (err) {return sendError(req, res, err);}
          else {
            const changes = {password:passHash, keyPrivate:newPrivateKey};
            revokeSessions(req, res, user._id, changes, function(version) {
              startSession(req, user._id, version);
              res.send({error:false});
            }, user.password);
          }
        });
      }
    });
  });
});

// Keep only digests on the account. Never accept legacy username-only codes.
const recoveryLifetime = 60 * 60 * 1000;
const invalidRecovery = 'This recovery link is invalid or expired. Please request a new one.';
let recoveryIndex;
function linkDigest(code) {
  return createHash('sha256').update(code).digest('hex');
}

function activeLink(code) {
  return {
    digest:linkDigest(code),
    expiresAt:{$gt:new Date(Date.now())}, attempts:{$lt:5}
  };
}

async function recoveryAccount(code) {
  if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return null;
  return db.collection('users').findOne({recoveryLinks:{$elemMatch:activeLink(code)}},
    {projection:{username:1}});
}

app.post('/passResetRequest', async function (req, res) {
  const {username,email} = req.body;
  if (!username || !email || typeof username !== 'string' || typeof email !== 'string') {
    return res.send({error:'Enter your username and recovery email.'});
  }
  if (rateLimited('reset-'+req.ip, 10)) return res.send({error:tooMany});
  recordAttempt('reset-'+req.ip);
  const users = db.collection('users');
  const done = () => res.send({error:false});
  try {
    const ref = await db.collection('userUrls').findOne({_id:username.toLowerCase()});
    if (!ref) return done();
    const user = await users.findOne({_id:getObjId(ref.authorID)}, {projection:{password:1,email:1}});
    if (!user?.email || !await bcrypt.compare(email,user.email)) return done();
    // Build once per process, before sending the first link.
    recoveryIndex ??= users.createIndex({'recoveryLinks.digest':1}, {sparse:true})
      .catch(err => { recoveryIndex = null; throw err; });
    await recoveryIndex;
    const code = randomBytes(32).toString('hex');
    const digest = linkDigest(code);
    const now = Date.now();
    const today = 'settings.recovery.'+pool.getCurDate();
    // Reserve the send atomically with the per-account cooldown and daily cap.
    const filter = {_id:user._id, password:user.password, email:user.email};
    const reserved = await users.updateOne({...filter,
      [today+'.6']:{$exists:false}, [today]:{$not:{$gte:new Date(now-600000)}}
    }, {$push:{[today]:new Date(now)}});
    if (!reserved.matchedCount) return done();
    const url = 'https://www.schlaugh.com/~recovery/'+code;
    try {
      await sendResendEmail({
        to:email, from:'noreply@schlaugh.com', subject:'schlaugh account recovery',
        html:'<a href="'+url+'">click here to reset your schlaugh password</a><br><br>'+
          'or paste the following link into your browser: schlaugh.com/~recovery/'+code+'<br><br>If you did not request a password reset for your schlaugh account, then kindly do nothing at all and the reset link will shortly be deactivated.<br><br>please do not reply to this email, or otherwise allow anyone to see its contents, as the reset link is a powerful secret. But if you need additional assistance accessing your account please do contact staff@schlaugh.com'
      });
    } catch {
      await users.updateOne({_id:user._id}, {$pull:{[today]:new Date(now)}});
      return sendError(req, res, 'could not send recovery email');
    }
    // A credential change while Resend was processing the email cancels issuance.
    const link = {digest, attempts:0, expiresAt:new Date(Date.now()+recoveryLifetime)};
    await users.updateOne(filter, {$push:{recoveryLinks:{$each:[link], $slice:-7}}});
    return done();
  } catch {
    return sendError(req, res, 'Unable to request password recovery.');
  }
});

app.get('/~recovery/:code', async function (req, res) {
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
  try {
    const user = await recoveryAccount(req.params.code);
    if (user) req.session = null;
    res.render('layout', {initProps:{user:false,recovery:true,code:user ? req.params.code : false}});
  } catch {
    res.status(503).send('Unable to check this link. Please try again.');
  }
});

app.post('/resetNameCheck', async function (req, res) {
  const {username,code,password} = req.body;
  const invalid = () => res.send({error:invalidRecovery});
  if (typeof username !== 'string' || !username) return invalid();
  try {
    const user = await recoveryAccount(code);
    if (!user) return invalid();
    const users = db.collection('users');
    // Recheck expiry and attempts at the write, including time spent hashing.
    const guard = () => ({_id:user._id,username:user.username,recoveryLinks:{$elemMatch:activeLink(code)}});
    if (username.toLowerCase() !== user.username.toLowerCase()) {
      const result = await users.findOneAndUpdate(guard(), {$inc:{'recoveryLinks.$.attempts':1}},
        {returnDocument:'after',projection:{recoveryLinks:1}});
      if (!result) return invalid();
      const link = result.recoveryLinks.find(item => item.digest === linkDigest(code));
      return res.send({error:false,attempt:link.attempts});
    }
    if (password === undefined) return res.send({error:false,verify:true});
    if (typeof password !== 'string') return invalid();
    const error = pool.passwordValidate(password);
    if (error) return res.send({error});
    const hash = await bcrypt.hash(password,10);
    // One document, one winner, even for two different links for this user.
    const result = await users.updateOne(guard(), {
      $set:{password:hash,keyPublic:null,keyPrivate:null},
      $unset:{recoveryLinks:1}, $inc:{sessionVersion:1}
    });
    if (!result.matchedCount) return invalid();
    res.send({error:false,victory:true});
  } catch {
    sendError(req, res, 'Unable to check recovery. Please try again.');
  }
});

// VIEW about page for site
app.get('/~', function (req, res) {
  renderLayout(req, res, {panel:"meta"});
});
app.get('/~faq', function (req, res) {
  renderLayout(req, res, {panel:"meta"});
});

///////////////

var renderLayout = function (req, res, data) {
  getSettings(req, res, function (resp) {
    if (!resp.user && (data.postCode === "MARK" || data.postCode === "FFTF" || data.postCode === "FFTT")) {
      data.postCode = undefined;
    }
    var initProps = {};
    for (var key in data) {if (data.hasOwnProperty(key)) {
        initProps[key] = data[key];
    }}
    for (var key in resp) {if (resp.hasOwnProperty(key)) {
        initProps[key] = resp[key];
    }}

    res.render('layout', {initProps:initProps});
  });
}

var return404author = function (req, res) {
  return renderLayout(req, res, {author: false, postCode:"TFFF", notFound: true,});
}

var getPostsOfFollowingWithTrackedTagsForADate = function(req, res) {   // get FEED
  var errMsg = "error retrieving the posts of following<br><br>";
  if (!req.body.date) {return sendError(req, res, errMsg+"malformed request 412");}
  readCurrentUser(req, res, errMsg, {list:['following', 'savedTags', 'muted']}, function (user) {
    if (!user.following || !user.following.length) {user.following = [];}
    if (!user.savedTags || !user.savedTags.length) {user.savedTags = [];}
    //
    getAuthorListFromTagListAndDate(req, res, errMsg, user.savedTags, req.body.date, function (resp) {
      // filter muted authors
      // if a user is being followed and muted, they get filtered out then added back in, this is intended
      if (user.muted) {
        for (var i = 0; i < resp.authorList.length; i++) {
          if (user.muted[resp.authorList[i]]) {
            resp.authorList.splice(i, 1);
            i--;
          }
        }
      }
      var authorList = resp.authorList.concat(user.following);
      postsFromAuthorListAndDate(req, res, errMsg, authorList, req.body.date, req.body.postRef, function (resp) {
        return sendPosts(res, {error:false, posts:resp.posts, tagList:user.savedTags});
      });
    });
  });
}

var getOnePageOfAnAuthorsPosts = function(req, res) {
  var errMsg = "author lookup error<br><br>";
  if (req.body.page === undefined) {req.body.page = 0;}
  req.body.page = parseInt(req.body.page);
  if (!Number.isSafeInteger(req.body.page * maxPostsPerPage) || req.body.page < 0) {return sendError(req, res, errMsg+"malformed request 301");}
  if (!req.body.author) {return sendError(req, res, errMsg+"malformed request 3020");}
  var authorID = req.body.author;
  //
  checkForUserUpdates(req, res, errMsg, authorID, function () {

    readUser(req, res, errMsg, authorID, {list:['username', 'posts', 'postList', 'iconURI', 'keyPublic', 'inbox', 'bio']}, function(author) {
      if (!author) {
        return res.send({error: false, four04: true,});      //404
      } else {

        var authorPic = getUserPic(author);
        var posts = [];

        var postsPerPage = getPostsPerPage(req);

        var pL = author.postList;
        // is the logged in user the very same author?
        if (!req.session.user || !ObjectId.isValid(req.session.user._id) || String(req.session.user._id) !== String(authorID)) {
          // no, so strip out private posts
          for (var i = 0; i < pL.length; i++) {
            if (pL[i] && author.posts[pL[i].date]) {
              if (author.posts[pL[i].date][pL[i].num].private) {
                pL.splice(i, 1);
                i--;
              }
            }
          }
        }

        var pages = Math.ceil(pL.length /postsPerPage);
        if (req.body.page === 0) {  // 0 indicates no page number given, open the last/most recent page
          var page = pages;
        } else {
          var page = req.body.page;
        }
        var start = (page * postsPerPage) - 1;
        for (var i = start; i > start - postsPerPage; i--) {
          if (pL[i] && author.posts[pL[i].date]) {
            // strip out posts we already have on FE in the postRef
            if (!req.body.postRef[author.posts[pL[i].date][pL[i].num].post_id]) {
              posts.push({
                ...readContent(author.posts[pL[i].date][pL[i].num]),
                tags: author.posts[pL[i].date][pL[i].num].tags,
                title: author.posts[pL[i].date][pL[i].num].title,
                url: author.posts[pL[i].date][pL[i].num].url,
                post_id: author.posts[pL[i].date][pL[i].num].post_id,
                date: pL[i].date,
                private: author.posts[pL[i].date][pL[i].num].private,
              });
            } else {
              posts.push({post_id: author.posts[pL[i].date][pL[i].num].post_id,})
            }
          }
        }
        var data = {
          error: false,
          posts: posts,
          authorData: {
            author: author.username,
            _id: author._id,
            authorPic: authorPic,
          },
          pages:pages,
        }
        if (req.body.needAuthorInfo) {
          data.authorInfo = getAuthorInfo(author, req);
        }
        return sendPosts(res, data);
      }
    });
  });
}

var getAllOfAnAuthorsPosts = function(req, res) { // this is the hack for "search"
  var errMsg = "author lookup error<br><br>";
  if (!req.body.author) {return sendError(req, res, errMsg+"malformed request 3010");}
  var authorID = req.body.author;
  //
  checkForUserUpdates(req, res, errMsg, authorID, function () {

    readUser(req, res, errMsg, authorID, {list:['username', 'posts', 'postList', 'iconURI', 'keyPublic', 'inbox', 'bio']}, function(author) {
      if (!author) {
        return res.send({error: false, four04: true,});      //404
      } else {
        var authorPic = getUserPic(author);

        var posts = [];
        var pL = author.postList;

        for (var i = pL.length-1; i > -1; i--) {
          if (pL[i]) {
            // strip out private posts
            if (!author.posts[pL[i].date][pL[i].num].private || (req.session.user && ObjectId.isValid(req.session.user._id) && String(req.session.user._id) === String(authorID))) {
              //
              if (!req.body.postRef[author.posts[pL[i].date][pL[i].num].post_id]) {
                posts.push({
                  ...readContent(author.posts[pL[i].date][pL[i].num]),
                  tags: author.posts[pL[i].date][pL[i].num].tags,
                  title: author.posts[pL[i].date][pL[i].num].title,
                  url: author.posts[pL[i].date][pL[i].num].url,
                  post_id: author.posts[pL[i].date][pL[i].num].post_id,
                  private: author.posts[pL[i].date][pL[i].num].private,
                  date: pL[i].date,
                });
              } else {
                posts.push({post_id: author.posts[pL[i].date][pL[i].num].post_id,})
              }
            }
          }
        }
        var data = {
          error: false,
          posts: posts,
          authorData: {
            author: author.username,
            _id: author._id,
            authorPic: authorPic,
          },
        }
        if (req.body.needAuthorInfo) {
          data.authorInfo = getAuthorInfo(author, req);
        }
        return sendPosts(res, data);
      }
    });
  });
}

var getAuthorInfo = function (author, req) {
  const bio = readContent(author.bio);
  var key = null;
  if (req.session.user) {
    var userID = getObjId(req.session.user._id);
    if (author.inbox && author.inbox.threads) {
      if (!author.inbox.threads[userID] || (!author.inbox.threads[userID].blocking && !author.inbox.threads[userID].blocked)) {
        if (author.keyPublic) {key = author.keyPublic}
      }
    }
  }
  var authorInfo = {
    bio: bio,
    key: key,
    _id: author._id,
    author: author.username,
    authorPic: getUserPic(author),
  }
  return authorInfo;
}

var getSinglePostFromAuthorAndDate = function (req, res) {
  var errMsg = "post retrieval error<br><br>";
  if (!req.body.author) {return sendError(req, res, errMsg+"malformed request 513");}
  var authorID = req.body.author;
  checkForUserUpdates(req, res, errMsg, authorID, function () {

    readUser(req, res, errMsg, authorID, {list:['username', 'iconURI', 'keyPublic', 'inbox', 'bio'], dates:[req.body.date]}, function(author) {
      var data = {error: false,}
      //
      if (!author) {data.four04 = true;}
      else {
        if (req.body.needAuthorInfo) {
          data.authorInfo = getAuthorInfo(author, req);
        }

        if (req.body.date && pool.isStringValidDate(req.body.date) && req.body.date <= pool.getCurDate() && author.posts && author.posts[req.body.date]) {
          // strip out private posts
          if (!author.posts[req.body.date][0].private || (req.session.user && ObjectId.isValid(req.session.user._id) && String(req.session.user._id) === String(authorID))) {
            var authorPic = getUserPic(author);
            author.posts[req.body.date][0].authorPic = authorPic;
            author.posts[req.body.date][0].author = author.username;
            author.posts[req.body.date][0]._id = author._id;
            author.posts[req.body.date][0].date = req.body.date;
            const post = author.posts[req.body.date][0];
            data.posts = [{...post, ...readContent(post)}];
          } else {
            data.authorInfo = null;
            data.four04 = true;
            data.existed = true;
          }
        } else {
          data.four04 = true;
        }
      }
      //
      return sendPosts(res, data);
    });
  });
}

var getAllOfAnAuthorsPostsWithTag = function (req, res) {
  var errMsg = "author/tag lookup error<br><br>";
  if (!req.body || !req.body.author || req.body.tag === undefined) {return sendError(req, res, errMsg+"malformed request 400");}
  var authorID = req.body.author;
  checkForUserUpdates(req, res, errMsg, authorID, function () {

    readUser(req, res, errMsg, authorID, {list:['username','posts','postList', 'iconURI', 'keyPublic', 'inbox', 'bio']}, function(author) {
      if (!author) { return res.send({error: false, four04: true,}); }      //404
      //
      var authorPic = getUserPic(author);
      var posts = [];
      var pL = author.postList;
      for (var i = pL.length-1; i > -1; i--) {
        // if the post object exists where it should in the first place
        if (author.posts[pL[i].date] && author.posts[pL[i].date][pL[i].num]) {
          // strip out private posts
          if (!author.posts[pL[i].date][pL[i].num].private || (req.session.user && ObjectId.isValid(req.session.user._id) && String(req.session.user._id) === String(authorID))) {
            
            // does it have the tags we want?
            const tags = author.posts[pL[i].date][pL[i].num].tags;
            if (tags) {
              // Normalize the requested tag
              const wantedTag = req.body.tag.toLowerCase();
            
              // Look for a matching tag key, case-insensitive
              const found = Object.keys(tags).some(
                key => key.toLowerCase() === wantedTag
              );
            
              if (found) {
                if (!req.body.postRef[author.posts[pL[i].date][pL[i].num].post_id]) {
                  posts.push({
                    ...readContent(author.posts[pL[i].date][pL[i].num]),
                    tags: author.posts[pL[i].date][pL[i].num].tags,
                    title: author.posts[pL[i].date][pL[i].num].title,
                    url: author.posts[pL[i].date][pL[i].num].url,
                    post_id: author.posts[pL[i].date][pL[i].num].post_id,
                    private: author.posts[pL[i].date][pL[i].num].private,
                    date: pL[i].date,
                  });
                } else {
                  posts.push({
                    post_id: author.posts[pL[i].date][pL[i].num].post_id,
                  });
                }
              }
            }
          }
        }
      }
      var data = {
        error: false,
        posts: posts,
        authorData: {
          author: author.username,
          _id: author._id,
          authorPic: authorPic,
        }
      }
      if (req.body.needAuthorInfo) {
        data.authorInfo = getAuthorInfo(author, req);
      }
      return sendPosts(res, data);
    });
  });
}

const maxPostsPerPage = 23; // largest choice in the settings menu
function getPostsPerPage(req) {
  const size = req.body.postsPerPage;
  return Number.isInteger(size) && size > 0 ? Math.min(size, maxPostsPerPage) : 7;
}

var getNthPageOfTaggedPostsByAnyAuthor = function (req, res) {
  var errMsg = "tag by page fetch error<br><br>"
  if (req.body.page === undefined) {req.body.page = 0;}
  req.body.page = parseInt(req.body.page);
  if (!req.body.tag || !Number.isSafeInteger(req.body.page * maxPostsPerPage) || req.body.page < 0) {return sendError(req, res, errMsg+"malformed request 710");}

  dbReadOneByID(req, res, errMsg, 'tagsByTag', req.body.tag.toLowerCase(), null, function (tagListing) {
    if (!tagListing || !tagListing.list || !tagListing.list.length) {  // tag does not exist/is empty
      return res.send({
        error:false,
        posts: [],
        list: [],
        pages: 0,
      });
    } else {
      var dateFilter = function (i) {
        if (tagListing.list[i] && tagListing.list[i].date > pool.getCurDate()) {
          tagListing.list.splice(i,1);
          dateFilter(i-1);
        }
      }
      dateFilter(tagListing.list.length-1);

      var postsPerPage = getPostsPerPage(req);

      filterMutedAuthors(req, res, errMsg, tagListing.list, function (filteredList) {
        var lookUpList = [];
        var totalPageCount = Math.ceil(filteredList.length /postsPerPage);
        if (req.body.page === 0) {  // 0 indicates no page number given, open the last/most recent page
          var page = totalPageCount;
        } else {
          var page = req.body.page;
        }
        var start = (page * postsPerPage) - 1;
        for (var i = start; i > start - postsPerPage; i--) {
          if (filteredList[i]) {
            lookUpList.push(filteredList[i]);
          }
        }
        postsFromListOfAuthorsAndDates(req, res, errMsg, lookUpList, req.body.postRef, function (resp) {
          if (resp.error) {return sendError(req, res, errMsg+resp.error);}
          else {
            return sendPosts(res, {
              error:false,
              posts: resp.posts,
              pages: totalPageCount,
            });
          }
        });
      });
    }
  });
}

var getAllPostsWithTagOnDate = function (req, res) {
  var errMsg = "tag fetch error<br><br>"
  if (!req.body.date || !req.body.tag || req.body.date > pool.getCurDate()) {return sendError(req, res, errMsg+"malformed request 712");}
  getAuthorListFromTagListAndDate(req, res, errMsg, [req.body.tag], req.body.date, function (resp) {
    if (resp.authorList.length === 0) {
      return res.send({error:false, posts:[],});
    } else {
      filterMutedAuthors(req, res, errMsg, resp.authorList, function (authorList) {
        postsFromAuthorListAndDate(req, res, errMsg, authorList, req.body.date, req.body.postRef, function (resp) {
          return sendPosts(res, {error:false, posts:resp.posts,});
        });
      });
    }
  });
}

var filterMutedAuthors = function (req, res, errMsg, authorList, callback) {
  idCheck(req, function (userID) {
    if (userID) {
      readCurrentUser(req, res, errMsg, {list:['muted']}, function (user) {
        if (user.muted) {
          if (authorList && authorList[0] && authorList[0].authorID) {         // for a post list, really
            for (var i = 0; i < authorList.length; i++) {
              if (user.muted[authorList[i].authorID]) {
                authorList.splice(i, 1);
                i--;
              }
            }
          } else {                              // for straight up list of authors
            for (var i = 0; i < authorList.length; i++) {
              if (user.muted[authorList[i]]) {
                authorList.splice(i, 1);
                i--;
              }
            }
          }
        }
        callback(authorList);
      });
    } else {
      callback(authorList);
    }
  });
}

var getBookMarkedPosts = function (req, res) {
  var errMsg = "bookmark list not successfully retrieved<br><br>";
  readCurrentUser(req, res, errMsg, {list:['bookmarks']}, function (user) {
    if (!user.bookmarks || user.bookmarks.length === undefined) {
      return res.send({error:false, posts:[],});
    } else {
      postsFromListOfAuthorsAndDates(req, res, errMsg, user.bookmarks, req.body.postRef, function (resp) {
        if (resp.error) {return sendError(req, res, errMsg+resp.error);}
        else {return sendPosts(res, {error:false, posts:resp.posts,});}
      });
    }
  });
}

app.post('/getPosts', function (req, res) {
  var errMsg = "post fetch error<br><br>"
  if (!req.body.postCode) {return sendError(req, res, errMsg+"malformed request 284");}
  var postCode = req.body.postCode;
  if (!req.body.postRef) {req.body.postRef = {}};
  if (req.body.date && req.body.date > pool.getCurDate()) {return sendError(req, res, errMsg+"NUH UH");}
  //
  // repsonse must have 'posts', and ,if not included w/ posts: 'authorData'
  if (postCode === "FTTT") {return sendError(req, res, errMsg+"this is not(yet) a valid option...you must have typed this in yourself to see if it exsisted. Do you want this to be paginated? Nag staff if you want this actually to be built.");}
  else if (postCode === "FTTF") {return getAllPostsWithTagOnDate(req, res);}
  else if (postCode === "FTFT" || postCode === "FTFF") {return getNthPageOfTaggedPostsByAnyAuthor(req, res);}
  else if (postCode === "FFTT") {return sendError(req, res, errMsg+"this is not(yet) a valid option...you must have typed this in yourself to see if it exsisted. Do you want this to be paginated? Nag staff if you want this actually to be built.");}
  else if (postCode === "FFTF") {return getPostsOfFollowingWithTrackedTagsForADate(req, res);}
  else if (postCode === "TTFT") {return sendError(req, res, errMsg+"this is not(yet) a valid option...you must have typed this in yourself to see if it exsisted. Do you want this to be paginated? Nag staff if you want this actually to be built.");}
  else if (postCode === "TTFF") {return getAllOfAnAuthorsPostsWithTag(req, res);}
  else if (postCode === "TFTF") {return getSinglePostFromAuthorAndDate(req, res);}
  else if (postCode === "TFFT" || postCode === "TFFF") {return getOnePageOfAnAuthorsPosts(req, res);}
  else if (postCode === "MARK") {return getBookMarkedPosts(req, res);}
  else if (postCode === "ALL") {return getAllOfAnAuthorsPosts(req, res);}
  else {return sendError(req, res, errMsg+"malformed request 433");}
});



// RSS feed for schlaugh, general ping
app.get('/~rss', function (req, res) {
  var feed = new RSS({
    title: 'schlaugh',
    description: "schlaugh is a quiet place for reading and writing",
    site_url: "https://www.schlaugh.com/",
    feed_url: "https://www.schlaugh.com/~rss",
    image_url: "https://i.imgur.com/22V1kHY.png",
  });

  // get the minutes until schlaupdate, no need to check the feed again until then (:
  var time = new Date(new Date().getTime() - 9*3600*1000);  //UTC offset by -9
  var hoursRemaining = 23 - time.getUTCHours();
  var minutesRemaining = 60 - time.getUTCMinutes();
  feed.ttl = (hoursRemaining*60) + minutesRemaining;

  for (var i = 0; i < 11; i++) {
    var date = pool.getCurDate(i);
    var description = "it is schlaupdate'o'clock on "+date+" and schlaugh still exists!";
    var title = date + " schlaupdate ping";

    feed.item({
      title: title,
      description: description,
      url: "https://www.schlaugh.com/~posts/" + date,
      date: date+"T09:00:00",
    });
  }

  res.type('application/rss+xml').send(feed.xml({ indent: true }));
});

// RSS feed route for an author
app.get('/:author/~rss', function (req, res) {
  var errMsg = "rss error<br><br>";
  if (!req.params.author) {return sendError(req, res, errMsg+"malformed request 3041");}

  getUserIdFromName(req, res, errMsg, req.params.author, function (authorID) {
    if (!authorID) {return res.send("author not found");}
    //
    checkForUserUpdates(req, res, errMsg, authorID, function () {
      readUser(req, res, errMsg, authorID, {list:['username','posts','postList','iconURI',]}, function(author) {
        if (!author) { return sendError(req, res, errMsg+"name found but unable to look up author's data"); }      //404
        //
        var feed = new RSS({
          title: author.username,
          description: "posts on schlaugh.com by "+author.username,
          site_url: "https://www.schlaugh.com/" +author.username,
          feed_url: "https://www.schlaugh.com/" +author.username+"/~rss",
        });
        if (author.iconURI) {
          feed.image_url = author.iconURI;
        }
        // get the minutes until schlaupdate, no need to check the feed again until then (:
        var time = new Date(new Date().getTime() - 9*3600*1000);  //UTC offset by -9
        var hoursRemaining = 23 - time.getUTCHours();
        var minutesRemaining = 60 - time.getUTCMinutes();
        feed.ttl = (hoursRemaining*60) + minutesRemaining;

        var itemCount = 0;
        for (var i = author.postList.length-1; i > -1 && itemCount < 11; i--) {
          var post = author.postList[i];
          if (!post || !author.posts[post.date] || !author.posts[post.date][post.num]) {continue;}
          var thisPost = author.posts[post.date][post.num];
          if (thisPost.private) {continue;}
          itemCount++;

          var description = "schlaugh post by "+author.username+" for "+post.date;
          if (thisPost.title) {
            var title = thisPost.title;
          } else {
            var title = description;
          }
          var tagString = "";
          if (thisPost.tags) {
            for (var tag in thisPost.tags) {
              if (thisPost.tags.hasOwnProperty(tag)) {
                tagString += tag + ", "
              }
            }
          }
          if (tagString !== "") {
            tagString = tagString.substr(0, (tagString.length-2));
            description = description + ", tagged:" +tagString;
          }
          feed.item({
            title: title,
            description: description,
            url: "https://www.schlaugh.com/~/" + thisPost.post_id,
            // categories: // eh? i could put the tags there i guess?
            //tags: thisPost.tags,
            date: post.date+"T09:00:00",
          });
        }

        res.type('application/rss+xml').send(feed.xml({ indent: true }));

      });
    });
  });
});


// Select account content at the database boundary. New account and settings
// fields stay private unless deliberately added here.
const exportFields = [
  '_id', 'username', 'accountCreatedOn', 'bio', 'iconURI', 'allowIndexing',
  'posts', 'postList', 'postListPending', 'drafts', 'pendingUpdates.updates', 'customURLs',
  'following', 'muted', 'bookmarks', 'savedTags', 'collapsed', 'games.schlaunquer',
  'inbox.threads', 'inbox.list', 'inbox.updatedOn', 'inbox.pending',
  ...['colors', 'font', 'preset', 'font-family', 'font-size', 'line-height',
    'letter-spacing', 'max-width', 'postsPerPage', 'imagePreferences', ...Object.keys(toggleableSettings)]
    .map(name => 'settings.' + name)
];

app.get('/~getAllMyData', function(req, res) {
  res.set('Cache-Control', 'no-store');
  var errMsg = "error getting all the data<br><br>";
  idScreen(req, res, errMsg, async function (_id) {
    if (req.method === 'HEAD') return res.end();
    const today = pool.getCurDate();
    // Reserve and read in one operation, including across tabs and dyno restarts.
    let user;
    try {
      user = await db.collection('users').findOneAndUpdate({
        _id, $or:[
          {exportDay:{$exists:false}}, {exportDay:{$lt:today}},
          {exportDay:today, exportCount:{$lt:2}}
        ]
      }, [{$set:{
        exportDay:today,
        exportCount:{$cond:[{$eq:['$exportDay',today]}, {$add:['$exportCount',1]}, 1]}
      }}], getProjection(exportFields));
    } catch {
      return sendError(req, res, errMsg);
    }
    if (!user) {
      const reset = Date.parse(today + 'T09:00:00Z') + dayMs;
      res.set('Retry-After', String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))));
      return res.status(429).type('text').send("woah there! Buddy? My pal? My guy? The premise of this here website is that it updates *once per day* so forgive me if I'm having a hard time understanding what possible legitimate use you could have for a *third* export of your account data within a single day?");
    }
    if (user.inbox) {
      // Apply the same delivery boundary as /getInbox without writing back.
      const box = user.inbox;
      // Older accounts may have only part of the current inbox structure.
      box.list ??= [];
      box.threads ??= {};
      box.pending ??= {};
      bumpThreadList(box);
      const threads = {};
      for (const id of box.list) {
        const conversation = box.threads[id];
        if (!conversation || !Array.isArray(conversation.thread)) continue;
        const {name, unread, blocking, thread} = conversation;
        threads[id] = {name, unread, blocking, thread:thread
          .filter(message => !message.inbound || message.date <= today)
          .map(({inbound, date, body, mediaVersion}) => ({inbound, date, body, mediaVersion}))};
      }
      user.inbox = {list:box.list, threads};
    }
    return res.send(user);
  });
});


// ------- **** ~ THE 14 ROUTES OF POST VIEWING ~ **** ------- //
// https://docs.google.com/spreadsheets/d/1JM39RfQonAbxT3VBbNwMEsqEO_96DG76RHoGStNMDJo/edit?usp=sharing
// #### = author/tag/date/page

//  MARK
app.get('/~bookmarks', function(req, res) {
  renderLayout(req, res, {postCode:"MARK"});
});
//	FTTT
app.get('/~tagged/:tag/:date/:page', function(req, res) {
  if (!pool.isStringValidDate(req.params.date)) {return return404author(req, res);}
  var page = parseInt(req.params.page);
  if (!Number.isInteger(page) || page < 0) {return return404author(req, res);}
  renderLayout(req, res, {tag:req.params.tag, page:page, date:req.params.date, postCode:"FTTT",});
});
//	FTTF and FTFT
app.get('/~tagged/:tag/:num', function(req, res) {
  var target = req.params.num;
  if (pool.isStringValidDate(target)) {
    renderLayout(req, res, {tag:req.params.tag, date:target, postCode:"FTTF",});
  } else {
    target = parseInt(target);
    if (Number.isInteger(target) && target >= -1) {
      renderLayout(req, res, {tag:req.params.tag, page:target, postCode:"FTFT"});
    } else {
      return return404author(req, res);
    }
  }
});
//	FTFF
app.get('/~tagged/:tag', function(req, res) {
  renderLayout(req, res, {tag:req.params.tag, page:0, postCode:"FTFF"});
});
//	FFTT
app.get('/~posts/:date/:page', function(req, res) {
  renderLayout(req, res, {date:req.params.date, page:req.params.page, postCode:"FFTT",});
});
//	FFTF
app.get('/~posts/:date', function(req, res) {
  renderLayout(req, res, {date:req.params.date, postCode:"FFTF",});
});
//	TTFT
app.get('/:author/~tagged/:tag/:page', function(req, res) {
  var author = req.params.author.toLowerCase();
  var page = parseInt(req.params.page);
  if (!Number.isInteger(page) || target < 0) {return return404author(req, res);}
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {
      return return404author(req, res);
    } else {
      renderLayout(req, res, {author:authorID, tag:req.params.tag, page:page, postCode:"TTFT",});
    }
  });
});
//	TTFF
app.get('/:author/~tagged/:tag', function(req, res) {
  var author = req.params.author.toLowerCase();
  var errMsg = "author lookup error<br><br>";
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {
      return return404author(req, res);
    } else {
      renderLayout(req, res, {author:authorID, tag:req.params.tag, postCode:"TTFF",});
    }
  });
});
//	SEARCH
app.get('/:author/~search/:target', function(req, res) {
  var author = req.params.author.toLowerCase();
  var errMsg = "author lookup error<br><br>";
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {
      return return404author(req, res);
    } else {
      renderLayout(req, res, {author:authorID, search:req.params.target, postCode:"ALL",});
    }
  });
});
//	TFTF
app.get('/~/:post_id', function (req, res) {
  var errMsg = "post lookup error";
  // if (ObjectId.isValid(req.params.post_id)) {req.params.post_id = getObjId(req.params.post_id);}
  // idk what that line above could possibly be doing? i'm commenting it out on 2026-01-01, we'll see if its absence causes problems...

  dbReadOneByID(req, res, errMsg, 'posts', req.params.post_id, getProjection(['date','authorID']), function (post) {
    if (!post) {    //404
      return renderLayout(req, res, {error: false, notFound: true, postCode:'TFTF', post_id: req.params.post_id});
    } else if (!post.authorID) {
      return renderLayout(req, res, {error: false, existed: true, notFound: true, postCode:'TFTF', post_id: req.params.post_id});
    } else {
      return renderLayout(req, res, {error: false, author:post.authorID, date:post.date, postCode:'TFTF', post_id: req.params.post_id});
    }
  });
});
//	TFFT and TFTF
app.get('/:author/~/:num', function(req, res) {
  var author = req.params.author.toLowerCase();
  var errMsg = "author lookup error<br><br>";
  var page = undefined;
  var date = undefined;
  var target = req.params.num;
  if (pool.isStringValidDate(target)) {
    date = target;
    var postCode = "TFTF";
  } else {
    target = parseInt(target);
    if (Number.isInteger(target) && target >= -1) {
      page = target;
      var postCode = "TFFT";
    } else {
      return return404author(req, res);
    }
  }
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {
      return return404author(req, res);
    } else {
      renderLayout(req, res, {author:authorID, page:page, date:date, postCode:postCode,});
    }
  });
});
// author custom URL
app.get('/:author/:path', function(req, res) {
  var author = req.params.author.toLowerCase();
  var errMsg = "author lookup error<br><br>";
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {return return404author(req, res);}
    readUser(req, res, errMsg, authorID, {list:['customURLs',]}, function(author) {
      if (!author) {return return404author(req, res);}
      if (author.customURLs && author.customURLs[req.params.path]) {
        // is the proposed custom url keyed to a post?
        return renderLayout(req, res, {author:authorID, date:author.customURLs[req.params.path].date, post_url:req.params.path, postCode:"TFTF",});
      } else {
        return renderLayout(req, res, {author: authorID, date:null, post_url:req.params.path, postCode:"TFTF",});
      }
    });
  });
});
//	TFFF
app.get('/:author', function(req, res) {
  var authorName = req.params.author.toLowerCase();
  var author = authorName.toLowerCase();
  var errMsg = "author lookup error<br><br>";
  getUserIdFromName(req, res, errMsg, author, function (authorID) {
    if (!authorID) {
      return return404author(req, res);
    } else {

      var allowIndexing = false;
      readUser(req, res, errMsg, authorID, {list:['allowIndexing', ]}, function(author) {
        if (!author) {return return404author(req, res);}
        if (author.allowIndexing) {
          allowIndexing = true;
        }

        return renderLayout(req, res, {author: authorID, page:0, allowIndexing:allowIndexing, postCode:"TFFF", authorName:authorName});
      });
    }
  });
});


///////////
app.set('port', (process.env.PORT || 3000));
// Start Server
app.listen(app.get('port'), function(){
  //
});

// If the Node process ends, close the DB connection
process.on('SIGINT', function() {
  db.close();
  process.exit(0);
});
