"use strict";

// a file for functions that are used on both front and back end

(function(exports){

  // Bump when an already open tab can no longer safely render new content.
  exports.contentVersion = '1';

  exports.runTests = function (tests) {
    var results = [];
    for (var i = 0; i < tests.length; i++) {
      if (tests[i][0] !== tests[i][1]) {
        tests[i][0] = i;
        results.push(tests[i]);
      }
    }
    if (results.length === 0) {
      results = "all "+tests.length+" tests are passing!"
    }
    return results;
  }

  exports.userNameValidate = function (x) {
    if (x === undefined || x === "") {
      return "empty string is not a valid username, sorry";
    }
    if (x.length > 64) {
      return 'name is too long';
    }
    if (/[^a-zA-Z0-9-_]/.test(x)) {
      return 'invalid name<br><br> valid characters include letters, numbers, "-" and "_"';
    }
    else {return false;}  // false indicates good, no problems
  }

  const commonPasswords = new Set([
    'password', 'password1', 'password123', 'password!', 'p@ssword', 'p@ssw0rd',
    '12345678', '123456789', '1234567890', '87654321', '11111111', '00000000',
    'qwertyuiop', 'qwerty123', 'qwerty12', 'abc12345', 'iloveyou', 'letmein1',
    'admin123', 'welcome1', 'schlaugh'
  ]);

  // Only for new passwords. Existing accounts can still sign in.
  exports.passwordValidate = function (x) {
    if (typeof x !== 'string' || Array.from(x).length < 8) {
      return "oh gosh i'm really sorry about this but unfortunately your password must be at least 8 characters long to ride this ride 😞";
    }
    // bcrypt only uses the first 72 UTF-8 bytes.
    if (new TextEncoder().encode(x).length > 72) return 'password is too long';
    if (!x.trim() || commonPasswords.has(x.trim().toLowerCase())) {
      return "I'VE HEARD THAT ONE BEFORE<br><br>idk maybe try something other than one of the most commonly used passwords";
    }
    return false;
  }

  exports.getCurDate = function (minusDays) {
    if (!minusDays) {minusDays = 0} //negative into the future
    var now = new Date(new Date().getTime() - 9*3600*1000 - minusDays*24*3600000);   //UTC offset by -9
    var year = now.getUTCFullYear();
    var mon = now.getUTCMonth()+1;
    if (mon < 10) {mon = "0"+mon}
    var date = now.getUTCDate();
    if (date < 10) {date = "0"+date}
    return year+"-"+mon+"-"+date;
  }

  exports.isStringValidDate = function (string) {
    if (typeof string !== 'string') {return false;}
    if (string.length !== 10 || string[4] !== "-" || string[7] !== "-" || !exports.isNumeric(string.slice(0,4)) || !exports.isNumeric(string.slice(5,7)) || !exports.isNumeric(string.slice(8,10))) {
      return false;
    } else {
      return true;
    }
  }

  exports.isNumeric = function (n) {
    return !isNaN(parseFloat(n)) && isFinite(n);
  }

  exports.validImageSize = function (size) {
    const valid = n => Number.isSafeInteger(n) && n > 0 && n < 1e9;
    return valid(size?.width) && valid(size?.height);
  }

  exports.validImagePreferences = function (prefs) {
    return prefs &&
      Number.isFinite(prefs.megapixels) && prefs.megapixels >= 0 && prefs.megapixels <= 1000;
  }

  // Keep root-relative links portable between local development and production.
  exports.webURL = function (value) {
    if (typeof value !== 'string') return null;
    let raw = value.trim();
    if (!raw || /[\x00-\x1f\x7f<>"\\]/.test(raw) || raw.startsWith('//')) return null;
    try {
      if (raw.startsWith('/')) {
        const url = new URL(raw, 'https://www.schlaugh.com');
        return url.pathname.startsWith('//') ? null : raw;
      }
      if (!/^https?:\/\//i.test(raw)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(raw)) return null;
        if (!raw.split(/[/?#]/)[0].includes('.')) return null;
        raw = 'https://' + raw;
      }
      const url = new URL(raw);
      if (!url.hostname || url.username || url.password) return null;
      return raw.replace(/^https?:/i, scheme => scheme.toLowerCase());
    } catch {
      return null;
    }
  }

}(typeof exports === 'undefined' ? this.pool = {} : exports));
