"use strict";

const markup = (() => {
  // Browser authoring vocabulary. Code and LaTeX have literal bodies,
  // notes have their own label grammar, and cut/note become UI controls.
  const formattingTags = Object.freeze('b i u s l c r ascii secret spoil quote li ul ol'.split(' '));
  const mediaAttributes = Object.freeze({
    a: Object.freeze(['href']),
    img: Object.freeze(['src','alt','title'])
  });
  const simpleTags = new Set(['</a>']);
  for (const name of [...formattingTags,'cut','note']) {
    simpleTags.add('<'+name+'>');
    simpleTags.add('</'+name+'>');
  }
  const escapeAttribute = s => s.replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/\r/g,'&#13;').replace(/\n/g,'&#10;');

  // Parse the entire opening tag, including quoted delimiters. Never splice
  // an unparsed suffix into the result. Stored and decrypted text is subject
  // to exactly the same attribute rules as input from the editor.
  function screen(text) {
    const imgList = [], linkList = [], invalidLinks = [];
    let error = false;
    if (typeof text !== 'string') text = '';
    const attr = /\s+([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/iy;
    const end = /\s*\/?>/y;
    // Legacy note labels end at "> and can contain quotation marks.
    // Never consume another note in search of a missing delimiter.
    const token = /<(code|latex)>[\s\S]*?(?:<\/\1>|$)|<note linkText="((?:[^"<]|"(?!>)|<(?!\/?note\b))*)">|<(img|a)(?=[\s/>])|<\/?[a-z]+\s*\/?>|</gi;
    let string = '', start = 0, match;
    // Only normalize complete media tags in the editable source. Escaping
    // prose and unfinished markup belongs exclusively to the rendered copy.
    let source = '', sourceStart = 0;
    while ((match = token.exec(text))) {
      string += text.slice(start, match.index);
      const [raw, literal, label, kind] = match;
      start = token.lastIndex;
      if (literal) {
        // Keep examples and formulae opaque, with consistent delimiter case.
        const name = literal.toLowerCase();
        const value = raw.slice(name.length+2);
        const close = '</'+name+'>';
        string += '<'+name+'>'+(value.slice(-close.length).toLowerCase() === close
          ? value.slice(0,-close.length)+close : value);
      } else if (label !== undefined) {
        // Note labels support inline formatting, never additional attributes.
        string += '<note linkText="'+label.replace(/"/g,'&quot;').replace(/<(?!\/?(?:b|i|u|s|cut|spoil)>)/gi,'&lt;')+'">';
      } else if (!kind) {
        if (/^<(br|hr)\s*\/?>$/i.test(raw)) string += '<'+raw.slice(1,3).toLowerCase()+'>';
        else string += simpleTags.has(raw.toLowerCase()) ? raw.toLowerCase() : raw.replace('<','&lt;');
      } else {
        const image = kind.toLowerCase() === 'img';
        const fields = Object.create(null);
        const allowed = mediaAttributes[kind.toLowerCase()];
        let invalid = false, part;
        attr.lastIndex = start;
        while ((part = attr.exec(text))) {
          const key = part[1].toLowerCase();
          if (Object.hasOwn(fields,key) || !allowed.includes(key)) invalid = true;
          fields[key] = part[2] ?? part[3];
          start = attr.lastIndex;
        }
        end.lastIndex = start;
        if (!end.test(text)) {
          // Reject a completed tag with unquoted, boolean or broken fields.
          if (/^[^<>]*>/.test(text.slice(start))) error = 'URL validation error';
          // Unfinished markup is editable text. Resume after the opening
          // delimiter so a following independent tag is still screened.
          string += '&lt;'+raw.slice(1);
          start = token.lastIndex;
          continue;
        }
        const tag = text.slice(match.index,end.lastIndex);
        start = token.lastIndex = end.lastIndex;
        const url = pool.webURL(image ? fields.src : fields.href);
        if (!image && !invalid && fields.href !== undefined && !url) {
          invalidLinks.push(fields.href);
          string += '<a>'; // Preserve the label without creating a destination.
          continue;
        }
        if (!url || invalid) {
          error = image ? 'the url for image '+(imgList.length+1)+' seems to be invalid' : 'URL validation error';
          string += tag.replace(/</g,'&lt;');
          continue;
        }
        let canonical;
        if (!image) {
          linkList.push(url);
          canonical = '<a href="'+url+'">';
        } else {
          imgList.push(url);
          canonical = '<img src="'+url+'"';
          for (const key of ['title','alt']) {
            if (Object.hasOwn(fields,key)) canonical += ' '+key+'="'+escapeAttribute(fields[key])+'"';
          }
          canonical += '>';
        }
        string += canonical;
        source += text.slice(sourceStart,match.index)+canonical;
        sourceStart = start;
      }
    }
    return {string:string+text.slice(start), source:source+text.slice(sourceStart), imgList, linkList, invalidLinks, error};
  }

  // Only for converting canonical markup back to Markdown in the editor.
  const imageTags = /<code>[\s\S]*?(?:<\/code>|$)|<latex>[\s\S]*?(?:<\/latex>|$)|<img src="([^"<>]+)"(?: title="[^"<>]*")?(?: alt="[^"<>]*")?>/g;
  return {screen, formattingTags, mediaAttributes, imageTags};
})();

const media = (() => {
  const defaults = {megapixels:25};
  let prefs = defaults;

  function preferences(value) {
    if (!pool.validImagePreferences(value)) return null;
    // Preserve the old opt-out when reading existing account or device settings.
    return {megapixels:value.auto === false ? 0 : value.megapixels};
  }

  function configure(userID, account = defaults) {
    const key = 'imagePreferences:'+userID;
    const settings = document.getElementById('image-preferences');
    let device;
    try {
      const saved = JSON.parse(localStorage.getItem(key));
      device = preferences(saved);
    } catch {} // Storage may be disabled.
    account = preferences(account) || defaults;
    prefs = device || account;
    if (!settings) return;
    $('image-preferences-note-top-plus').innerHTML = iconBank.expand;
    $('image-preferences-note-top-minus').innerHTML = iconBank.collapse;
    $('image-preferences-note-close').innerHTML = iconBank.collapse;
    const fields = settings.querySelectorAll('select,input');
    const limit = settings.querySelector('[name=megapixels]');
    limit.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        limit.blur();
      }
    };
    let savedAccount = account;
    let saving = Promise.resolve();
    function refresh() {
      prefs = device || account;
      for (const field of fields) {
        field.value = field.name === 'scope' ? (device ? 'device' : 'account') : prefs[field.name];
      }
    }
    refresh();
    settings.onchange = event => {
      const field = event.target;
      if (!field.checkValidity()) {
        field.value = prefs[field.name];
        return;
      }
      const next = {megapixels:limit.valueAsNumber};
      try {
        if (field.name === 'scope') {
          if (field.value === 'device') {
            localStorage.setItem(key, JSON.stringify(account));
            device = account;
          } else {
            localStorage.removeItem(key);
            device = null;
          }
        } else if (device) {
          localStorage.setItem(key, JSON.stringify(next));
          device = next;
        } else {
          // Serialize writes without stealing focus or resetting an in-progress edit.
          account = next;
          refresh();
          saving = saving.then(async () => {
            const response = await fetch('/image-settings', {method:'POST',
              headers:{'Content-Type':'application/json'}, body:JSON.stringify(next)});
            if (!response.ok || (await response.json()).error !== false) throw Error();
            savedAccount = next;
          }).catch(() => {
            if (account === next) {
              account = savedAccount;
              if (!device) refresh();
            }
            uiAlert('settings not successfully updated');
          });
          return saving;
        }
      } catch {
        uiAlert('settings not successfully updated');
      }
      refresh();
    };
  }

  // Browsers can expose intrinsic dimensions before load, even without CORS.
  // Stop the probe once we have them. Never wait indefinitely for a remote host.
  function measure(src, deadline) {
    return new Promise(resolve => {
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      const timer = setInterval(() => {
        if (img.naturalWidth || Date.now() >= deadline) finish();
      }, 50);
      function finish() {
        clearInterval(timer);
        img.onload = img.onerror = null;
        const w = img.naturalWidth, h = img.naturalHeight;
        img.removeAttribute('src');
        resolve(w && h ? {width:w, height:h} : null);
      }
      img.onload = img.onerror = finish;
      img.src = src;
    });
  }

  function decodedURL(raw) {
    const template = document.createElement('template');
    template.innerHTML = '<img src="'+raw+'">';
    return pool.webURL(template.content.firstChild.getAttribute('src'));
  }

  async function prepare(text) {
    const parsed = markup.screen(text);
    if (parsed.error) return uiAlert(parsed.error);
    // Saving a quote or editing a draft must respect manual loading too.
    const queue = prefs.megapixels === 0 ? [] : [...new Set(parsed.imgList)];
    const sizes = new Map();
    const deadline = Date.now() + 4000;
    async function worker() {
      while (queue.length && Date.now() < deadline) {
        const raw = queue.pop();
        const src = decodedURL(raw);
        if (src) sizes.set(raw, await measure(src, deadline));
      }
    }
    await Promise.all(Array.from({length:Math.min(3,queue.length)}, worker));
    return {text:parsed.source, imageSizes:parsed.imgList.map(src => sizes.get(src) || null)};
  }

  const avatarPixels = new Map();
  function avatarAllowed(url) {
    return prefs.megapixels > 0 && (avatarPixels.get(url) || 0) <= prefs.megapixels*1e6;
  }

  function avatar(img, src) {
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    const url = pool.webURL(src);
    img.onload = null;
    img.hidden = !url || !avatarAllowed(url);
    if (img.hidden) {
      img.removeAttribute('src');
      return;
    }
    // Avatar records contain just a URL. Measure on first lazy load.
    img.style.visibility = 'hidden';
    img.onload = () => {
      avatarPixels.set(url, img.naturalWidth*img.naturalHeight);
      img.hidden = !avatarAllowed(url);
      img.style.visibility = '';
    };
    img.src = url;
  }

  function approvalID(src) {
    return (glo.userID || 'guest')+':'+new URL(src,location.href).href;
  }

  // Remember only explicit clicks, scoped to this tab and account. Keep
  // private message URLs out of storage by using a digest as the key.
  const approvals = new Set();
  async function digest(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2,'0')).join('');
  }

  // Messages carry the same body and hints inside the ciphertext. Only the
  // server's envelope marks pre-migration messages, never decrypted text.
  function unpackMessage(message, text) {
    let body = text, imageSizes = [];
    if (message.mediaVersion === 1) {
      try {
        const data = JSON.parse(text);
        if (typeof data?.body === 'string' && Array.isArray(data.imageSizes)) {
          body = data.body;
          imageSizes = data.imageSizes;
        }
      } catch {} // Older clients can still send plain strings.
    }
    return {body, imageSizes, legacyImages:message.mediaVersion === undefined};
  }

  function warnSubmission({body,imageSizes}, checkImages) {
    const {imgList, invalidLinks} = markup.screen(body);
    const warnings = [];
    if (invalidLinks.length) {
      const urls = invalidLinks.map(url => '<code>'+escHtml(url)+'</code>').join('<br>');
      const plural = invalidLinks.length > 1;
      warnings.push('heads up, your '+(plural ? 'urls:<br>' : 'url:<br>')+urls+
        (plural ? '<br>do not seem to be validly shaped links' : ' does not seem to be a validly shaped link')+
        '<br>might want to check that');
    }
    if (checkImages && prefs.megapixels) {
      const warning = failedImageWarning(imgList,imageSizes);
      if (warning) warnings.push(warning);
    }
    if (warnings.length) uiAlert(warnings.join('<br><br>'));
  }

  function failedImageWarning(imgList,imageSizes) {
    const urls = new Set(imgList
      .filter((src,index) => !imageSizes?.[index])
      .map(decodedURL).filter(Boolean));
    if (!urls.size) return;
    const links = document.createElement('div');
    links.className = 'failed-image-links';
    for (const url of urls) {
      const link = document.createElement('a');
      link.href = url;
      link.textContent = url;
      link.className = 'special';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.append(document.createElement('br'),link);
    }
    const plural = urls.size > 1;
    return 'hey just so you know<br>'+(plural ? 'some images' : 'an image')+
      ' you tried to include in your post '+(plural ? 'have' : 'has')+
      ' not been able to be loaded and displayed in your own browser, so maybe check that you got the '+
      (plural ? 'links' : 'link')+' right:'+links.outerHTML;
  }

  function brokenImage(img, target = img) {
    // Empty alt text suppresses the browser's own broken image indicator.
    const box = document.createElement('span');
    box.className = 'held-image broken-image main-background';
    box.setAttribute('role','img');
    box.setAttribute('aria-label',img.alt || 'broken image');
    box.title = img.alt || img.title;
    box.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="currentColor">'+
      '<path d="M2 2h12l4 4v6l-5-3-4 4-3-3-4 2zM2 14l4-2 3 3 4-4 5 3v4H2z"/></svg>';
    target.replaceWith(box);
  }

  function hold(img, src, known, w, h, remember) {
    const box = document.createElement('span');
    box.className = 'held-image main-background';
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'load-image';
    load.textContent = known ? 'click to load\n'+w+' x '+h+'\nimage' : 'click to attempt\nto load image of\nunknown size';
    if (img.alt) load.title = img.alt;
    const help = document.createElement('button');
    help.type = 'button';
    help.className = 'image-help special';
    help.textContent = '(?)';
    box.append(load,help);
    const limit = prefs.megapixels;
    help.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      const size = w*h/1e6;
      if (!known) return uiAlert("schlaugh has as of yet been unable to properly load and determine the dimensions of this image. We're not really sure what the deal is, but most likely just a broken image link");
      const which = limit === defaults.megapixels ? 'the default' : 'your';
      uiAlert('this image is '+size+' megapixels, which is above '+which+' limit of '+limit+
        '<br><br>to display such images automatically in the future, visit your image settings');
    };
    const id = approvalID(src);
    function reveal() {
      if (load.disabled) return;
      // The actual size can exceed a smaller hint after a completed load.
      if (img.complete && img.naturalWidth) return box.replaceWith(img);
      load.disabled = true;
      box.setAttribute('aria-busy','true');
      // Keep the placeholder in the layout until the browser has a result.
      img.addEventListener('load', () => box.replaceWith(img), {once:true});
      img.onerror = () => brokenImage(img, box);
      box.append(img);
      img.src = src;
    }
    const key = remember && crypto.subtle && digest(id).then(hash => 'shown:'+hash);
    if (key) key.then(name => {
      if (sessionStorage.getItem(name) && box.parentNode) reveal();
    }).catch(() => {});
    load.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if (remember) approvals.add(id);
      if (key) key.then(name => sessionStorage.setItem(name,'1')).catch(() => {});
      reveal();
    };
    return box;
  }

  // Final boundary for old posts, decrypted messages and generated markup.
  // Only these HTML elements can leave the inert template. Strip every
  // attribute except the small set of renderer-owned IDs/classes. Links
  // and images are replaced separately with fresh, URL-checked nodes.
  const bodyTags = new Set([...markup.formattingTags, ...Object.keys(markup.mediaAttributes),
    'br','hr','code','latex','x','button','icon','innernote','innercut']);
  const controlClasses = new Set(['special text-button','text-button special','expand-button',
    'removed expand-button','removed','removed expandable','text-button collapse-button-bottom filter-focus']);
  function cleanBody(content) {
    for (const el of content.querySelectorAll('*')) {
      const tag = el.localName;
      if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !bodyTags.has(tag)) {
        el.remove();
        continue;
      }
      if (tag === 'a' || tag === 'img') continue;
      const id = el.id, classes = el.className;
      for (const attr of [...el.attributes]) el.removeAttributeNode(attr);
      if (['x','br','icon','innercut','innernote','button'].includes(tag) &&
          /^[\w-]+-\d+(?:-br|-note-(?:close|top-plus|top-minus))?$/.test(id)) el.id = id;
      if (['icon','innercut','innernote','button'].includes(tag) && controlClasses.has(classes)) el.className = classes;
    }
    // Create controls from code, never from an inline handler.
    for (const icon of content.querySelectorAll('icon')) {
      icon.innerHTML = icon.id.endsWith('-minus') ? iconBank.collapse : iconBank.expand;
    }
    for (const button of content.querySelectorAll('button')) {
      button.type = 'button';
      const note = button.id.match(/^([\w-]+)-(\d+)(-note-close)?$/);
      if (note) {
        const bottom = Boolean(note[3]);
        const n = Number(note[2]) - Number(bottom);
        const post = note[1];
        if (bottom) button.innerHTML = iconBank.collapse;
        button.onclick = () => collapseNote(post+'-'+n,post+'-'+(n+1),!bottom,post,bottom);
      } else if (button.nextElementSibling?.localName === 'innercut') {
        button.onclick = () => {
          button.nextElementSibling.classList.remove('removed');
          button.classList.add('removed');
        };
      }
    }
    for (const old of content.querySelectorAll('spoil')) {
      const a = content.ownerDocument.createElement('a');
      a.className = 'spoil text-button';
      a.href = '#';
      a.onclick = event => { event.preventDefault(); toggleSpoil(a); };
      while (old.firstChild) a.append(old.firstChild);
      old.replaceWith(a);
    }
    const macros = {};
    for (const math of content.querySelectorAll('latex > x')) {
      katex.render(math.textContent, math, {throwOnError:false, trust:false, maxSize:2, macros});
    }
  }

  // A template is inert. No image request can start before the reader's
  // preferences and the saved dimensions have been checked.
  function render(target, html, post, preview) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const content = template.content;
    const anchors = content.querySelectorAll('a');
    cleanBody(content);
    const links = [];
    for (const old of anchors) {
      if (!content.contains(old)) continue;
      const a = content.ownerDocument.createElement('a');
      while (old.firstChild) a.append(old.firstChild);
      old.replaceWith(a);
      const url = pool.webURL(old.getAttribute('href'));
      if (!url) continue;
      a.className = 'clicky special';
      a.target = '_blank';
      a.href = url;
      a.rel = 'noopener noreferrer';
      const origin = new URL(url, location.origin).origin;
      a.classList.toggle('ex-link', origin !== location.origin && origin !== 'https://www.schlaugh.com');
      links.push(a);
    }

    const images = content.querySelectorAll('img');
    const sources = images.length ? markup.screen(post?.body).imgList : [];
    let position = 0;
    for (const old of images) {
      const index = position++;
      const src = pool.webURL(old.getAttribute('src'));
      if (!src) { old.replaceWith(old.alt); continue; }
      // A formatting change that shifts an image must never associate it
      // with the dimensions of a different URL.
      const matches = index < sources.length && decodedURL(sources[index]) === src;
      const size = matches && post.imageSizes?.[index];
      const w = size?.width, h = size?.height;
      const known = pool.validImageSize(size);
      const limit = prefs.megapixels*1e6;
      const automatic = limit > 0 && (known ? w*h <= limit : matches && post.legacyImages === true);
      const approved = !preview && approvals.has(approvalID(src));
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => brokenImage(img);
      img.alt = old.alt;
      img.title = old.title;
      // A remote file may change, and the writer may have supplied incorrect
      // hints. Recheck before showing it. The request itself has already begun.
      if (automatic && !approved) img.style.visibility = 'hidden';
      if (known && automatic) { img.width = w; img.height = h; }
      img.onload = () => {
        const width = img.naturalWidth, height = img.naturalHeight;
        if (automatic && !approved && width*height > limit) {
          img.onload = null;
          img.replaceWith(hold(img,src,true,width,height,!preview));
        }
        img.style.visibility = '';
        if (!width || !height || (width === w && height === h)) return;
        img.removeAttribute('width');
        img.removeAttribute('height');
        if (!matches || !post.imageRevision || !glo.userID) return;
        if (post.preview ? known : !post.post_id || post.private) return;
        const target = post.preview ? {preview:post.preview, date:post.date} : {post_id:post.post_id};
        fetch('/image-discrepancy', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({...target,index,width,height,imageRevision:post.imageRevision,
            previous:known ? {width:w,height:h} : null})
        }).catch(() => {});
      };
      if (automatic || approved) {
        img.src = src;
        old.replaceWith(img);
      } else {
        old.replaceWith(hold(img,src,known,w,h,!preview));
      }
    }
    target.replaceChildren(content);
    if (preview) showLinks(preview, links);
  }

  function showLinks(row, links) {
    row.replaceChildren();
    if (!links.length) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'below-editor-button-alt';
    button.textContent = 'see all links';
    row.append(button);
    button.onclick = () => {
      const box = document.createElement('div');
      box.className = 'post draft-links';
      const title = document.createElement('u');
      title.textContent = 'Links';
      const help = document.createElement('button');
      help.type = 'button';
      help.className = 'special text-button';
      help.textContent = '(?)';
      help.onclick = () => uiAlert("this is all the links in your post collected into one convenient location such that you can, theoretically, pop them all open real quick and make sure they work correctly to link to the thing to which you meant to link to");
      title.append(help);
      box.append(title);
      for (const a of links) {
        const link = document.createElement('a');
        link.href = a.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'special';
        link.textContent = a.textContent && a.textContent !== a.href ? a.textContent+' — '+a.href : a.href;
        box.append(link);
      }
      const collapse = document.createElement('button');
      collapse.type = 'button';
      collapse.className = 'collapse-button-bottom filter-focus';
      collapse.setAttribute('aria-label','collapse links');
      collapse.innerHTML = iconBank.collapse;
      collapse.onclick = () => {
        row.replaceChildren(button);
        button.focus();
      };
      box.append(collapse);
      row.replaceChildren(box);
      help.focus({preventScroll:true});
    };
  }
  return {prepare, unpackMessage, warnSubmission, render, avatar, avatarAllowed, measure, configure};
})();
