// Emotes Downloader dashboard (runs in the browser). Plain JS, no libraries.
// Everything from Discord (server names, emoji names, user names) is shown with textContent, never innerHTML.
(function () {
  "use strict";
  var CFG = JSON.parse(document.getElementById("config").textContent || "{}");
  var main = document.getElementById("main");
  var nav = document.getElementById("nav");
  var ME = null;

  // ------------------------------------------------------------ tiny DOM helper
  function el(tag, attrs) {
    var e = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === "text") e.textContent = v;
      else if (k === "class") e.className = v;
      else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) c.forEach(function (x) { if (x) e.appendChild(x); });
      else e.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return e;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function show() { clear(main); for (var i = 0; i < arguments.length; i++) if (arguments[i]) main.appendChild(arguments[i]); }

  var toastTimer = null;
  function toast(msg, bad) {
    var t = document.getElementById("toast");
    t.textContent = msg;
    t.className = "toast" + (bad ? " err" : "");
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 4000);
  }

  // ------------------------------------------------------------ API
  function api(method, path, body, isForm) {
    var opts = { method: method, headers: {}, credentials: "same-origin" };
    if (body !== undefined) {
      if (isForm) opts.body = body;
      else { opts.headers["content-type"] = "application/json"; opts.body = JSON.stringify(body); }
    }
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (r.status === 401) { ME = null; navTo("/"); throw new Error(data.error || "Please log in."); }
        if (!r.ok) {
          var err = new Error(data.error || ("Error " + r.status));
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function icon(g, size) {
    var box = el("div", { class: "gicon" });
    if (g.icon) {
      box.appendChild(el("img", { src: "https://cdn.discordapp.com/icons/" + g.id + "/" + g.icon + ".png?size=" + (size || 64), alt: "" }));
    } else {
      box.textContent = (g.name || "?").split(/\s+/).map(function (w) { return w.charAt(0); }).join("").slice(0, 3);
    }
    return box;
  }

  function avatarUrl(u) {
    if (u.avatar) return "https://cdn.discordapp.com/avatars/" + u.id + "/" + u.avatar + ".png?size=64";
    return "https://cdn.discordapp.com/embed/avatars/" + (Number(BigInt(u.id) >> 22n) % 6) + ".png";
  }

  // ------------------------------------------------------------ navigation
  function navTo(path) {
    if (location.pathname !== path) history.pushState({}, "", path);
    render();
  }
  window.addEventListener("popstate", render);
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[data-nav]");
    if (a && !e.ctrlKey && !e.metaKey && e.button === 0) { e.preventDefault(); navTo(a.getAttribute("href")); }
  });

  // The Windows app, linked from every page (top bar), the start page and the server list.
  var APP_URL = "https://github.com/ISdook/emotes-downloader";
  function appBanner() {
    return el("a", { class: "appbanner", href: APP_URL, target: "_blank", rel: "noopener" },
      el("div", { class: "grow" },
        el("div", { class: "t", text: "Emotes Downloader for Windows" }),
        el("div", { class: "d", text: "The free desktop app: save 7TV emotes as Discord emojis and stickers, cut big ones into pieces, "
          + "convert your own files, and send them all to your servers at once." })),
      el("span", { class: "btn" }, "Get the desktop app ↗"));
  }

  // The server page points to our own desktop app: the easier way to add emotes.
  function appCard() {
    var hidden = false;
    try { hidden = sessionStorage.getItem("hideSponsor") === "1"; } catch (e) { /* storage blocked */ }
    if (hidden) return null;
    var card = el("div", { class: "sponsor" });
    var close = el("button", { class: "x", title: "Hide for now", "aria-label": "Hide", onclick: function () {
      try { sessionStorage.setItem("hideSponsor", "1"); } catch (e) { /* storage blocked */ }
      card.remove();
    } }, "×");
    card.appendChild(el("span", { class: "tag", text: "Our desktop app" }));
    card.appendChild(el("img", { src: "/icon.png", alt: "", width: "52", height: "52" }));
    card.appendChild(el("div", { class: "grow" },
      el("div", { class: "t", text: "Adding emotes is easier in our Emotes Downloader app" }),
      el("div", { class: "d", text: "Free for Windows. Pick many emotes and send them all at once, shrink any GIF or video to fit, "
        + "preview the cut before you add it, and make stickers that always fit 512 KB." })));
    card.appendChild(el("a", { class: "btn", href: APP_URL + "/releases/latest", target: "_blank", rel: "noopener" }, "Get the app ↗"));
    card.appendChild(close);
    return card;
  }

  // Fill / Stretch / Bars / Crop, the same names as the desktop app.
  var FIT = "fill";
  try { FIT = localStorage.getItem("fit") || "fill"; } catch (e) { /* storage blocked */ }
  var FIT_HELP = {
    fill: "Fills the square(s). Only stretches a little; a shape further off gets see-through bars.",
    stretch: "Always stretched to fill every square.",
    bars: "Nothing is cut off. Empty space becomes see-through.",
    crop: "Fills every square by trimming the edges.",
  };
  function fitSelect(onchange) {
    var sel = el("select", { "aria-label": "Fit", title: "How the emote fills its square(s)" },
      el("option", { value: "fill" }, "Fit: Fill"), el("option", { value: "stretch" }, "Fit: Stretch"),
      el("option", { value: "bars" }, "Fit: Bars"), el("option", { value: "crop" }, "Fit: Crop"));
    sel.value = FIT_HELP[FIT] ? FIT : "fill";
    sel.addEventListener("change", function () {
      FIT = sel.value;
      try { localStorage.setItem("fit", FIT); } catch (e) { /* storage blocked */ }
      if (onchange) onchange();
    });
    return sel;
  }

  // Admins: a ZIP of every emote or sticker (the same page as /emote zip and /sticker zip, opened in a new tab).
  function downloadZip(gid, type, btn) {
    var tab = window.open("", "_blank");            // opened now, while the click still counts, so it isn't blocked
    if (btn) { btn.disabled = true; }
    api("POST", "/api/guilds/" + gid + "/export-link", { type: type }).then(function (r) {
      if (tab) { tab.opener = null; tab.location.href = r.url; } else { navTo(r.url); }
    }).catch(function (e) {
      if (tab) tab.close();
      toast(e.message, true);
    }).then(function () { if (btn) btn.disabled = false; });
  }

  // A still picture made into an exact square in the browser (stickers: 320 x 320 PNG), with the chosen fit.
  // Nothing heavy runs on the server.
  function squareImage(file, size, fit) {
    return new Promise(function (ok, bad) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth || 1, h = img.naturalHeight || 1;
        var mode = fit === "fill" ? (w / h >= 0.87 && w / h <= 1.15 ? "stretch" : "bars") : fit;
        var c = document.createElement("canvas");
        c.width = size; c.height = size;
        var x = c.getContext("2d");
        x.imageSmoothingQuality = "high";
        if (mode === "stretch") {
          x.drawImage(img, 0, 0, size, size);
        } else {
          var sc = mode === "crop" ? Math.max(size / w, size / h) : Math.min(size / w, size / h);
          var nw = w * sc, nh = h * sc;
          x.drawImage(img, (size - nw) / 2, (size - nh) / 2, nw, nh);
        }
        URL.revokeObjectURL(url);
        c.toBlob(function (b) { b ? ok(b) : bad(new Error("Couldn't read this picture.")); }, "image/png");
      };
      img.onerror = function () { URL.revokeObjectURL(url); bad(new Error("Couldn't read this picture.")); };
      img.src = url;
    });
  }
  // Animated PNG (APNG) or animated WebP? Browsers call both plain "image/png" / "image/webp", and drawing them
  // on a canvas keeps only the first frame, so they must be spotted by their bytes.
  function animatedKind(file) {
    return file.slice(0, 256 * 1024).arrayBuffer().then(function (buf) {
      var b = new Uint8Array(buf);
      var s = "";
      for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
      if (s.slice(1, 4) === "PNG") {
        var idat = s.indexOf("IDAT"), actl = s.indexOf("acTL");
        return actl > 0 && (idat < 0 || actl < idat) ? "apng" : null;
      }
      if (s.slice(0, 4) === "RIFF" && s.slice(8, 12) === "WEBP") {
        return s.indexOf("ANIM") > 0 || (s.slice(12, 16) === "VP8X" && (b[20] & 2)) ? "webp" : null;
      }
      return null;
    }).catch(function () { return null; });
  }

  function readSize(file) {
    return new Promise(function (ok) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); ok({ w: img.naturalWidth, h: img.naturalHeight }); };
      img.onerror = function () { URL.revokeObjectURL(url); ok(null); };
      img.src = url;
    });
  }

  function renderNav() {
    clear(nav);
    nav.appendChild(el("a", { href: "/changelog", "data-nav": true, class: "btn ghost small navlog", title: "What's new on the website and the bot" }, "📝 Changelog"));
    nav.appendChild(el("a", { href: APP_URL, target: "_blank", rel: "noopener", class: "btn ghost small navapp",
      title: "The free Windows app on GitHub" }, "⬇ Desktop app"));
    if (ME) {
      nav.appendChild(el("a", { href: "/dashboard", "data-nav": true, class: "btn ghost small" }, "My servers"));
      nav.appendChild(el("span", { class: "me" }, el("img", { src: avatarUrl(ME), alt: "" }), el("span", { text: ME.name })));
      nav.appendChild(el("a", { href: "/login?switch=1", class: "btn ghost small", title: "Log in with another Discord account" }, "Switch account"));
      nav.appendChild(el("button", { class: "btn ghost small", onclick: function () {
        api("POST", "/logout").then(function () { ME = null; navTo("/"); });
      } }, "Log out"));
    } else {
      nav.appendChild(el("a", { href: "/login", class: "btn discord small" }, "Log in with Discord"));
    }
  }

  function loadMe() {
    return fetch("/api/me", { credentials: "same-origin" }).then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (me) { ME = me; renderNav(); return me; }).catch(function () { ME = null; renderNav(); });
  }

  // Every page drawn gets a number. A slow answer for a page you already left (e.g. you opened a server and
  // went back to the list) checks it and does nothing, instead of drawing over the page you're on now.
  var pageGen = 0;
  function render() {
    pageGen++;
    main.className = "";             // every page starts normal width; the server page widens itself
    var p = location.pathname.replace(/\/+$/, "") || "/";
    if (CFG.error) { show(el("div", { class: "card center pad" }, el("p", { class: "bad", text: CFG.error }),
      el("a", { href: "/", class: "btn ghost" }, "Back to the start"))); CFG.error = ""; return; }
    if (p === "/privacy") return legal("privacy");
    if (p === "/export") return exporter();
    if (p === "/terms") return legal("terms");
    if (p === "/changelog") return changelog();
    if (p === "/dashboard") return ME ? dashboard() : landing(true);
    var m = /^\/dashboard\/(\d{15,21})$/.exec(p);
    if (m) return ME ? server(m[1]) : landing(true);
    return landing(false);
  }

  // ------------------------------------------------------------ landing
  function landing(needLogin) {
    var feat = function (t, d) { return el("div", { class: "card" }, el("h3", { text: t }), el("p", { text: d })); };
    show(
      el("section", { class: "hero" },
        el("h1", null, "Your 7TV emotes, ", el("span", { text: "in your Discord server" }), " in seconds"),
        el("p", { text: needLogin ? "Log in with Discord to see your servers." :
          "Log in with Discord, pick a server and add emotes from 7TV. Or use /emote add in your server. Free, and the bot only touches emojis and stickers." }),
        el("div", { class: "row" },
          ME ? el("a", { href: "/dashboard", "data-nav": true, class: "btn big" }, "Open my servers")
             : el("a", { href: "/login", class: "btn discord big" }, "Log in with Discord"),
          el("a", { href: "/api/invite", class: "btn ghost big", id: "addbot" }, "Add the bot to a server")),
        el("p", { class: "count", id: "count", hidden: true }),
        el("p", { class: "whatsnew" }, el("a", { href: "/changelog", "data-nav": true }, "What's new: " + WEB_CHANGES[0].title + " →"))),
      el("h2", { class: "section-title", text: "What you can do" }),
      el("section", { class: "features" },
        feat("Browse 7TV", "Search, sort and add 7TV emotes right from your server's page. Wide emotes are cut into pieces like :KEKW1: :KEKW2:."),
        feat("/emote add in Discord", "Paste a 7TV link in any channel. It keeps the 7TV name, cut:True cuts wide emotes into pieces, and fit: picks Fill, Stretch, Bars or Crop."),
        feat("Download everything", "Admins get a ZIP of all the server's emotes or stickers, from the dashboard or with /emote zip and /sticker zip."),
        feat("Emojis and stickers", "Add stickers from 7TV or your own pictures, see your free slots, and rename or delete in one place."),
        feat("Server settings", "Pick which channels and roles can use the bot, and a log channel that shows every emote and sticker change."),
        feat("Only your servers", "You only see servers where you can add emojis. Nobody else sees yours.")),
      appBanner());
    liveCount();
    fetch("/api/config").then(function (r) { return r.json(); }).then(function (c) {
      var a = document.getElementById("addbot");
      if (a && c.invite) a.href = c.invite;
    });
  }

  // Live "used in N servers" counter on the landing page (refreshes every 30 seconds while it's open).
  var countTimer = null;
  function liveCount() {
    clearTimeout(countTimer);
    var c = document.getElementById("count");
    if (!c) return;
    fetch("/api/stats").then(function (r) { return r.json(); }).then(function (d) {
      if (typeof d.servers !== "number") return;
      clear(c);
      c.appendChild(el("span", { class: "dot" }));
      c.appendChild(el("b", { text: d.servers.toLocaleString("en-US") }));
      c.appendChild(document.createTextNode(d.servers === 1 ? " server uses the bot" : " servers use the bot"));
      c.hidden = false;
    }).catch(function () {}).then(function () {
      if (document.getElementById("count")) countTimer = setTimeout(liveCount, 30000);
    });
  }

  // ------------------------------------------------------------ my servers
  function dashboard() {
    var page = pageGen;
    show(el("p", { class: "muted center pad", text: "Loading your servers…" }));
    var go = function (fresh) {
      api("GET", "/api/guilds" + (fresh ? "?fresh=1" : "")).then(function (d) {
        if (page !== pageGen) return;
        var ready = el("div", { class: "servers" });
        d.ready.forEach(function (g) {
          ready.appendChild(el("a", { class: "server", href: "/dashboard/" + g.id, "data-nav": true }, icon(g),
            el("div", { class: "grow" }, el("div", { class: "name", text: g.name }), el("div", { class: "sub", text: "Manage emotes →" }))));
        });
        if (!d.ready.length) ready.appendChild(el("div", { class: "empty", text: "The bot isn't in any of your servers yet. Invite it below." }));
        var inv = el("div", { class: "servers" });
        d.invite.forEach(function (g) {
          inv.appendChild(el("div", { class: "server off" }, icon(g),
            el("div", { class: "grow" }, el("div", { class: "name", text: g.name }), el("div", { class: "sub", text: "The bot isn't here yet" })),
            el("a", { class: "btn discord small", href: g.invite, target: "_blank", rel: "noopener" }, "Invite")));
        });
        if (!d.invite.length) inv.appendChild(el("div", { class: "empty", text: "No other servers where you can add bots." }));
        show(
          el("div", { class: "tabs" }, el("h2", { text: "Your servers" }), el("span", { class: "grow" }),
            el("button", { onclick: function () { go(true); } }, "Refresh")),
          ready, el("h2", { text: "Invite the bot" }), inv,
          el("p", { class: "faint", text: "After inviting the bot, come back here. The list refreshes by itself." }),
          appBanner());
      }).catch(function (e) {
        if (page !== pageGen) return;
        show(el("div", { class: "card center pad" }, el("p", { class: "bad", text: e.message })));
      });
    };
    go(false);
    window.onfocus = function () { if (location.pathname === "/dashboard" && page === pageGen) go(true); };
  }

  // ------------------------------------------------------------ one server
  function server(gid) {
    window.onfocus = null;
    var page = pageGen;
    show(el("p", { class: "muted center pad", text: "Loading the server…" }));
    api("GET", "/api/guilds/" + gid).then(function (g) {
      if (page !== pageGen) return;
      var state = { tab: "emojis", q: "" };
      var bar = function (label, used, limit) {
        var pct = Math.min(100, Math.round(used * 100 / Math.max(1, limit)));
        return el("div", { class: "card bar" + (used >= limit ? " full" : "") },
          el("div", { class: "label" }, el("span", { text: label }), el("span", { text: used + " / " + limit })),
          el("div", { class: "track" }, (function () { var f = el("div", { class: "fill" }); f.style.width = pct + "%"; return f; })()));
      };
      var result = el("div", { class: "result" });
      var addLine = function (ok, text) {
        result.insertBefore(el("div", { class: ok ? "good" : "bad", text: (ok ? "✓ " : "✗ ") + text }), result.firstChild);
      };
      var link = el("input", { type: "text", placeholder: "Paste a 7TV emote link, e.g. https://7tv.app/emotes/…" });
      var nameIn = el("input", { type: "text", placeholder: "Name (empty = 7TV name)", maxlength: "32" });
      var cutBox = el("input", { type: "checkbox", checked: true });
      var fitHelp = el("span", { class: "faint small-text" });
      var fitSel = fitSelect(function () { fitHelp.textContent = FIT_HELP[fitSel.value]; });
      fitHelp.textContent = FIT_HELP[fitSel.value];
      var cutRow = el("div", { class: "row optrow" },
        el("label", { class: "check" }, cutBox, " Cut wide emotes into pieces (:name1: :name2: …)"), fitSel, fitHelp);
      var addBtn = el("button", { class: "btn", onclick: function () {
        if (!link.value.trim()) { link.focus(); return; }
        addBtn.disabled = true; addBtn.textContent = "Adding…";
        api("POST", "/api/guilds/" + gid + "/7tv", { link: link.value.trim(), name: nameIn.value.trim() || undefined, cut: cutBox.checked, fit: fitSel.value })
          .then(function (r) {
            var names = (r.emojis || [r.emoji]).map(function (e) { return ":" + e.name + ":"; });
            if (r.pieces > 1) {
              addLine(true, "Added in " + r.pieces + " pieces: " + names.join(" ") + ". Type them together to show the whole emote.");
            } else {
              addLine(true, "Added " + names[0] + (r.note ? ". " + r.note : ""));
            }
            if (r.error) addLine(false, "Only " + names.length + " of " + r.pieces + " pieces were added: " + r.error);
            link.value = ""; nameIn.value = ""; reload(state.tab === "browse" || state.tab === "settings");
          })
          .catch(function (e) { addLine(false, e.message); })
          .then(function () { addBtn.disabled = false; addBtn.textContent = "Add emote"; });
      } }, "Add emote");
      link.addEventListener("keydown", function (e) { if (e.key === "Enter") addBtn.click(); });

      // upload your own files (≤ 256 KB emoji)
      var fileIn = el("input", { type: "file", accept: "image/png,image/gif,image/jpeg,image/webp", multiple: true, hidden: true });
      var drop = el("div", { class: "drop", onclick: function () { fileIn.click(); } },
        "Or drop image files here (PNG, GIF, JPEG or WebP, 256 KB max each). Use the desktop app to shrink bigger ones.");
      var upload = function (files) {
        Array.prototype.forEach.call(files, function (f) {
          var name = f.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 32) || "emote";
          if (name.length < 2) name += "_";
          if (f.size > 256 * 1024) { addLine(false, f.name + " is " + Math.round(f.size / 1024) + " KB. Emojis must be 256 KB or smaller."); return; }
          var rd = new FileReader();
          rd.onload = function () {
            api("POST", "/api/guilds/" + gid + "/emojis", { name: name, image: rd.result })
              .then(function (r) { addLine(true, "Added :" + r.emoji.name + ":"); reload(); })
              .catch(function (e) { addLine(false, ":" + name + ": " + e.message); });
          };
          rd.readAsDataURL(f);
        });
      };
      fileIn.addEventListener("change", function () { upload(fileIn.files); fileIn.value = ""; });
      ["dragenter", "dragover"].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add("over"); }); });
      ["dragleave", "drop"].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove("over"); }); });
      drop.addEventListener("drop", function (e) { upload(e.dataTransfer.files); });

      // ---- add stickers: a 7TV emote (made 320 x 320 by the server) or your own files
      var sResult = el("div", { class: "result" });
      var sLine = function (ok, text) {
        sResult.insertBefore(el("div", { class: ok ? "good" : "bad", text: (ok ? "✓ " : "✗ ") + text }), sResult.firstChild);
      };
      var sLink = el("input", { type: "text", placeholder: "Paste a 7TV emote link to make it a sticker" });
      var sName = el("input", { type: "text", placeholder: "Name (empty = 7TV name)", maxlength: "30" });
      var sFitHelp = el("span", { class: "faint small-text" });
      var sFit = fitSelect(function () { sFitHelp.textContent = FIT_HELP[sFit.value]; });
      sFitHelp.textContent = FIT_HELP[sFit.value];
      var sBtn = el("button", { class: "btn", onclick: function () {
        if (!sLink.value.trim()) { sLink.focus(); return; }
        sBtn.disabled = true; sBtn.textContent = "Adding…";
        api("POST", "/api/guilds/" + gid + "/7tv", { as: "sticker", link: sLink.value.trim(), name: sName.value.trim() || undefined, fit: sFit.value })
          .then(function (r) {
            sLine(true, "Added the sticker " + r.sticker.name + (r.size && r.size < 320 ? " (made " + r.size + " px to fit 512 KB; Discord shows stickers at 160 px, so it looks the same)" : ""));
            sLink.value = ""; sName.value = ""; reload();
          })
          .catch(function (e) { sLine(false, e.message); })
          .then(function () { sBtn.disabled = false; sBtn.textContent = "Add sticker"; });
      } }, "Add sticker");
      sLink.addEventListener("keydown", function (e) { if (e.key === "Enter") sBtn.click(); });
      var sFileIn = el("input", { type: "file", accept: "image/png,image/apng,image/gif,image/jpeg,image/webp", multiple: true, hidden: true });
      var sDrop = el("div", { class: "drop", onclick: function () { sFileIn.click(); } },
        "Or drop your own pictures here. Still pictures are made 320 × 320 with the fit above. GIFs and animated PNGs are added as they are (512 KB max).");
      var sNote = el("p", { class: "faint small-text", text: "Animated 7TV emotes become GIF stickers (Discord doesn't take WebP stickers). "
        + "Short ones fit; long ones are often over Discord's 512 KB. The desktop app makes them fit by lowering colors and frames." });
      var sendSticker = function (blob, name, fileName) {
        var fd = new FormData();
        fd.append("name", name);
        fd.append("file", blob, fileName);
        return api("POST", "/api/guilds/" + gid + "/stickers", fd, true);
      };
      var sUpload = function (files) {
        Array.prototype.forEach.call(files, function (f) {
          var name = f.name.replace(/\.[^.]+$/, "").replace(/\s+/g, " ").trim().slice(0, 30);
          if (name.length < 2) name = (name + "_sticker").slice(0, 30);
          var type = (f.type || "").toLowerCase();
          var job;
          if (type === "image/gif" || type === "image/apng") {
            if (f.size > 512 * 1024) { sLine(false, f.name + " is " + Math.round(f.size / 1024) + " KB. Animated stickers must be 512 KB or smaller. The desktop app can shrink it."); return; }
            job = sendSticker(f, name, f.name);
          } else if (type === "image/png" || type === "image/jpeg" || type === "image/webp") {
            job = animatedKind(f).then(function (anim) {
              // Animated PNG: sent as it is, like a GIF (a canvas would keep only the first frame).
              if (anim === "apng") {
                if (f.size > 512 * 1024) throw new Error("it's " + Math.round(f.size / 1024) + " KB. Animated stickers must be 512 KB or smaller. The desktop app can shrink it.");
                return sendSticker(f, name, f.name.replace(/\.[^.]+$/, "") + ".png");
              }
              // Animated WebP can't be a sticker, and a canvas would make it a still picture without saying so.
              if (anim === "webp") throw new Error("animated WebP can't be a Discord sticker. Turn it into a GIF first (the desktop app's Converter can).");
              return readSize(f);
            }).then(function (sz) {
              if (sz && sz.ok) return sz;             // already sent (animated PNG)
              if (type === "image/png" && sz && sz.w === 320 && sz.h === 320 && f.size <= 512 * 1024) return sendSticker(f, name, f.name);
              return squareImage(f, 320, sFit.value).then(function (b) {
                if (b.size > 512 * 1024) throw new Error("It's still " + Math.round(b.size / 1024) + " KB at 320 × 320. Stickers must be 512 KB or smaller.");
                return sendSticker(b, name, name.replace(/[^\w-]+/g, "_") + ".png");
              });
            });
          } else {
            sLine(false, f.name + ": stickers can be PNG, APNG, GIF, JPEG or WebP pictures."); return;
          }
          job.then(function (r) { sLine(true, "Added the sticker " + r.sticker.name); reload(); })
            .catch(function (e) { sLine(false, name + ": " + e.message); });
        });
      };
      sFileIn.addEventListener("change", function () { sUpload(sFileIn.files); sFileIn.value = ""; });
      ["dragenter", "dragover"].forEach(function (t) { sDrop.addEventListener(t, function (e) { e.preventDefault(); sDrop.classList.add("over"); }); });
      ["dragleave", "drop"].forEach(function (t) { sDrop.addEventListener(t, function (e) { e.preventDefault(); sDrop.classList.remove("over"); }); });
      sDrop.addEventListener("drop", function (e) { sUpload(e.dataTransfer.files); });
      var stickerCard = el("div", null, el("h2", { text: "Add stickers" }),
        el("div", { class: "card" }, el("div", { class: "addrow" }, sLink, sName, sBtn),
          el("div", { class: "row optrow" }, sFit, sFitHelp), sNote, sDrop, sFileIn, sResult));

      var listBox = el("div", { class: "grid" });
      var search = el("input", { type: "search", placeholder: "Search…", oninput: function () { state.q = search.value.toLowerCase(); draw(); } });
      // The server's menu: a sidebar on the left, Settings first so it's easy to find.
      var side = el("nav", { class: "side", "aria-label": "Server menu" });
      var TITLES = { settings: "Server settings", emojis: "Emojis", stickers: "Stickers", browse: "Browse 7TV", history: "History" };
      var head = el("div", { class: "panelhead" });
      var addCard = null;
      var go = function (id) { state.tab = id; drawTabs(); draw(); };
      var mkItem = function (id, ico, label, sub, extra) {
        extra = extra || {};
        var b = el("button", { class: "item" + (state.tab === id ? " on" : "") + (extra.cls ? " " + extra.cls : ""),
          title: extra.title || "", onclick: function () { go(id); } },
          el("span", { class: "ico", text: ico }),
          el("span", { class: "txt" }, el("span", { class: "l", text: label }), el("span", { class: "s", text: sub })),
          extra.count != null ? el("span", { class: "cnt", text: String(extra.count) }) : null);
        if (extra.disabled) b.disabled = true;
        return b;
      };
      var drawTabs = function () {
        clear(side);
        side.appendChild(el("div", { class: "sidehead", text: "Server menu" }));
        side.appendChild(g.can_settings
          ? mkItem("settings", "⚙", "Server settings", "Channels, roles, log channel", { cls: "hl" })
          : mkItem("settings", "⚙", "Server settings", "Needs Manage Server", { cls: "hl", disabled: true,
              title: "Only members with Manage Server or Administrator can change the bot's settings" }));
        side.appendChild(el("div", { class: "sep" }));
        side.appendChild(mkItem("emojis", "😀", "Emojis", "See, add, rename, delete", { count: g.emojis.length }));
        side.appendChild(mkItem("stickers", "🏷", "Stickers", "Your server's stickers", { count: g.stickers.length }));
        side.appendChild(mkItem("browse", "🔎", "Browse 7TV", "Search and add emotes"));
        side.appendChild(mkItem("history", "🕘", "History", "What was added and by who"));
        clear(head);
        head.appendChild(el("h2", { text: TITLES[state.tab] || "" }));
        head.appendChild(el("span", { class: "grow" }));
        if (state.tab === "emojis" || state.tab === "stickers") {
          head.appendChild(search);
          var isE = state.tab === "emojis";
          var n = isE ? g.emojis.length : g.stickers.length;
          if (g.can_manage && n) {
            var zb = el("button", { class: "btn ghost small", title: "A ZIP of every " + (isE ? "emote (animated and still)" : "sticker") + " in this server" });
            zb.textContent = "⬇ Download all (.zip)";
            zb.addEventListener("click", function () { downloadZip(gid, isE ? "emotes" : "stickers", zb); });
            head.appendChild(zb);
          }
        }
        if (addCard) addCard.hidden = state.tab !== "emojis";
        if (stickerCard) stickerCard.hidden = state.tab !== "stickers";
      };
      var drawGen = 0;                     // a late History / Settings answer for a section you left is ignored
      var draw = function () {
        var mine = ++drawGen;
        var current = function () { return mine === drawGen && page === pageGen; };
        clear(listBox);
        listBox.className = state.tab === "emojis" || state.tab === "stickers" ? "grid" : "";
        if (state.tab === "browse") { browser(listBox, gid, function () { reload(true); }); return; }
        if (state.tab === "settings") { settingsView(listBox, gid, current); return; }
        if (state.tab === "history") {
          listBox.appendChild(el("p", { class: "muted", text: "Loading…" }));
          api("GET", "/api/guilds/" + gid + "/history").then(function (h) {
            if (!current()) return;
            clear(listBox);
            if (!h.items.length) { listBox.appendChild(el("div", { class: "empty", text: "Nothing added with Emotes Downloader yet." })); return; }
            var t = el("table", { class: "hist card" });
            h.items.forEach(function (r) {
              t.appendChild(el("tr", null,
                el("td", { class: r.ok ? "good" : "bad", text: r.ok ? "✓" : "✗" }),
                el("td", { text: (r.kind === "emoji" ? ":" + r.name + ":" : r.name) }),
                el("td", { class: "muted", text: r.user_name || "" }),
                el("td", { class: "faint", text: ({ app: "desktop app", web: "dashboard", "7tv": "7TV link", command: "/emote add" })[r.source] || r.source }),
                el("td", { class: "faint", text: r.ok ? new Date(r.created_at).toLocaleString() : (r.error || "") })));
            });
            listBox.appendChild(t);
          }).catch(function (e) { if (!current()) return; clear(listBox); listBox.appendChild(el("p", { class: "bad", text: e.message })); });
          return;
        }
        var items = state.tab === "emojis" ? g.emojis : g.stickers;
        items = items.filter(function (x) { return !state.q || x.name.toLowerCase().indexOf(state.q) >= 0; });
        if (!items.length) { listBox.appendChild(el("div", { class: "empty", text: state.q ? "Nothing matches." : "None yet." })); return; }
        items.forEach(function (x) {
          var isE = state.tab === "emojis";
          var src = isE ? "https://cdn.discordapp.com/emojis/" + x.id + "." + (x.animated ? "gif" : "png") + "?size=96"
                        : "https://media.discordapp.net/stickers/" + x.id + "." + (x.format === 4 ? "gif" : "png") + "?size=160";
          var acts = g.can_manage ? el("div", { class: "acts" },
            el("button", { class: "btn ghost small", onclick: function () { rename(isE, x); } }, "Rename"),
            el("button", { class: "btn danger small", onclick: function () { remove(isE, x); } }, "Delete")) : null;
          var pic = !isE && x.format === 3                   // Lottie (animated vector): Discord has no picture for it
            ? el("div", { class: "lottie", title: "Lottie sticker (only Discord can show it)", text: "Lottie" })
            : el("img", { src: src, alt: x.name, loading: "lazy" });
          listBox.appendChild(el("div", { class: "emo", title: isE ? ":" + x.name + ":" : x.name },
            pic, el("div", { class: "n", text: x.name }), acts));
        });
      };
      var rename = function (isE, x) {
        var n = prompt("New name" + (isE ? " (letters, numbers or _, 2–32 characters)" : " (2–30 characters)"), x.name);
        if (!n || n === x.name) return;
        api("PATCH", "/api/guilds/" + gid + "/" + (isE ? "emojis" : "stickers") + "/" + x.id, { name: n.trim() })
          .then(function () { toast("Renamed to " + n.trim()); reload(); })
          .catch(function (e) { toast(e.message, true); });
      };
      var remove = function (isE, x) {
        if (!confirm("Delete " + (isE ? ":" + x.name + ":" : x.name) + " from " + g.name + "? This can't be undone.")) return;
        api("DELETE", "/api/guilds/" + gid + "/" + (isE ? "emojis" : "stickers") + "/" + x.id)
          .then(function () { toast("Deleted " + x.name); reload(); })
          .catch(function (e) { toast(e.message, true); });
      };
      var bars = el("div", { class: "bars" });
      var drawBars = function () {
        clear(bars);
        bars.appendChild(bar("Emojis", g.static, g.limit));
        bars.appendChild(bar("Animated emojis", g.animated, g.limit));
        bars.appendChild(bar("Stickers", g.stickers.length, g.sticker_limit));
      };
      // quiet = only the counters (keeps the 7TV browser / settings as they are)
      var reload = function (quiet) {
        api("GET", "/api/guilds/" + gid).then(function (n) {
          g = n; drawBars(); drawTabs();
          if (!quiet || state.tab === "emojis" || state.tab === "stickers") draw();
        }).catch(function () {});
      };
      addCard = el("div", null, el("h2", { text: "Add emotes" }),
        el("div", { class: "card" }, el("div", { class: "addrow" }, link, nameIn, addBtn), cutRow, drop, fileIn, result));
      drawBars(); drawTabs(); draw();
      main.className = "wide";
      show(
        el("div", { class: "ghead" }, icon(g, 128),
          el("div", { class: "grow" }, el("h1", { text: g.name }),
            el("div", { class: "muted", text: "Boost level " + g.tier + (g.can_manage ? "" : " · you can add emojis, but not rename or delete them") })),
          el("a", { href: "/dashboard", "data-nav": true, class: "btn ghost" }, "← All servers")),
        el("div", { class: "srv" }, side,
          el("div", { class: "srvmain" }, bars, appCard(), addCard, stickerCard, head, listBox)));
    }).catch(function (e) {
      if (page !== pageGen) return;
      show(el("div", { class: "card center pad" }, el("p", { class: "bad", text: e.message }),
        el("a", { href: "/dashboard", "data-nav": true, class: "btn ghost" }, "← All servers")));
    });
  }

  // ------------------------------------------------------------ 7TV browser (inside a server)
  // Search / sort / filter 7TV, page through the results and add one with Add to server (auto name or your
  // own name, and cut a wide emote into pieces). Adding goes through /api/guilds/<id>/7tv, which checks the
  // same server permissions as everything else.
  var BROWSE = { q: "", sort: "trending", anim: "all", page: 1 };
  function cleanName(n) {
    n = String(n || "").replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
    if (!n) n = "emote";
    if (n.length < 2) n += "_";
    return n.slice(0, 32);
  }
  function pieceNamesJs(name, count) {
    if (count <= 1) return [name];
    var base = name.slice(0, 32 - String(count).length) || "emote";
    var out = [];
    for (var i = 1; i <= count; i++) out.push(base + i);
    return out;
  }

  function browser(box, gid, added) {
    var q = el("input", { type: "search", placeholder: "Search 7TV, e.g. KEKW, catJAM, OdaMeeting…", value: BROWSE.q });
    var sortSel = el("select", { "aria-label": "Sort" },
      el("option", { value: "trending" }, "Trending"), el("option", { value: "top" }, "Popular"), el("option", { value: "new" }, "New"));
    var animSel = el("select", { "aria-label": "Type" },
      el("option", { value: "all" }, "All emotes"), el("option", { value: "animated" }, "Animated"), el("option", { value: "static" }, "Still"));
    sortSel.value = BROWSE.sort; animSel.value = BROWSE.anim;
    var grid = el("div", { class: "grid tv" });
    var pager = el("div", { class: "pager" });
    var status = el("p", { class: "muted small-text" });
    var seq = 0;                       // only the newest search may draw (answers can arrive out of order)
    var go = function (page) {
      BROWSE.q = q.value.trim(); BROWSE.sort = sortSel.value; BROWSE.anim = animSel.value; BROWSE.page = page || 1;
      var mine = ++seq;
      clear(grid); clear(pager);
      grid.appendChild(el("div", { class: "empty", text: "Loading 7TV…" }));
      var qs = "?q=" + encodeURIComponent(BROWSE.q) + "&sort=" + BROWSE.sort + "&anim=" + BROWSE.anim + "&page=" + BROWSE.page;
      api("GET", "/api/7tv/search" + qs).then(function (d) {
        if (mine !== seq) return;
        clear(grid);
        var pages = Math.max(1, Math.min(100, Math.ceil(d.total / d.per_page)));
        var sorted = BROWSE.q && BROWSE.sort === "trending" ? " (sorted by popularity)" : "";
        // 7TV can't search for still emotes only: they're picked out of each page, so the total and the page
        // count are for all emotes, and a page can have fewer than usual.
        status.textContent = BROWSE.anim === "static"
          ? "Still emotes only" + sorted + ". 7TV can't filter these, so some pages have fewer emotes."
          : d.total.toLocaleString("en-US") + " emotes" + sorted;
        if (!d.items.length) grid.appendChild(el("div", { class: "empty", text: "No emotes found on this page." }));
        d.items.forEach(function (e) {
          var badges = el("div", { class: "badges" });
          if (e.animated) badges.appendChild(el("span", { class: "badge", text: "GIF" }));
          if (e.pieces > 1) badges.appendChild(el("span", { class: "badge wide", text: e.pieces + " pieces" }));
          grid.appendChild(el("div", { class: "emo tvcard", title: e.name + (e.owner ? " by " + e.owner : "") },
            badges,
            el("img", { src: e.preview, alt: e.name, loading: "lazy" }),
            el("div", { class: "n", text: e.name }),
            el("div", { class: "o", text: e.owner ? "by " + e.owner : "" }),
            el("button", { class: "btn small", onclick: function () { addDialog(gid, e, added); } }, "Add to server")));
        });
        var prev = el("button", { class: "btn ghost small", onclick: function () { go(BROWSE.page - 1); } }, "← Previous");
        var next = el("button", { class: "btn ghost small", onclick: function () { go(BROWSE.page + 1); } }, "Next →");
        prev.disabled = BROWSE.page <= 1; next.disabled = BROWSE.page >= pages;
        pager.appendChild(prev);
        pager.appendChild(el("span", { class: "muted", text: "Page " + BROWSE.page + " of " + pages }));
        pager.appendChild(next);
      }).catch(function (e) {
        if (mine !== seq) return;
        clear(grid); grid.appendChild(el("div", { class: "empty bad", text: e.message }));
      });
    };
    q.addEventListener("keydown", function (e) { if (e.key === "Enter") go(1); });
    sortSel.addEventListener("change", function () { go(1); });
    animSel.addEventListener("change", function () { go(1); });
    box.appendChild(el("div", { class: "card tvbar" }, q, sortSel, animSel,
      el("button", { class: "btn", onclick: function () { go(1); } }, "Search"),
      el("a", { class: "btn ghost", href: "https://7tv.app/emotes", target: "_blank", rel: "noopener" }, "7tv.app ↗")));
    box.appendChild(status);
    box.appendChild(grid);
    box.appendChild(pager);
    go(BROWSE.page);
  }

  // Add to server: auto name (7TV's, cleaned for Discord) or your own, and Cut for wide emotes.
  function addDialog(gid, e, added) {
    var auto = cleanName(e.name);
    var dlg = el("dialog", { class: "dlg" });
    var nameIn = el("input", { type: "text", maxlength: "32", placeholder: auto });
    var cut = el("input", { type: "checkbox", checked: e.pieces > 1 });
    var fitHelp = el("div", { class: "faint small-text" });
    var fitSel = fitSelect(function () { fitHelp.textContent = FIT_HELP[fitSel.value]; });
    fitHelp.textContent = FIT_HELP[fitSel.value];
    var namesLine = el("div", { class: "faint small-text" });
    var result = el("div", { class: "result" });
    var showNames = function () {
      var base = nameIn.value.trim() ? cleanName(nameIn.value) : auto;
      var n = cut.checked && e.pieces > 1 ? e.pieces : 1;
      namesLine.textContent = "Will be added as " + pieceNamesJs(base, n).map(function (x) { return ":" + x + ":"; }).join(" ");
    };
    nameIn.addEventListener("input", showNames);
    cut.addEventListener("change", showNames);
    var addBtn = el("button", { class: "btn", onclick: function () {
      addBtn.disabled = true; addBtn.textContent = "Adding…";
      api("POST", "/api/guilds/" + gid + "/7tv", { link: e.id, name: nameIn.value.trim() || undefined, cut: e.pieces > 1 && cut.checked, fit: fitSel.value })
        .then(function (r) {
          var names = (r.emojis || [r.emoji]).map(function (x) { return ":" + x.name + ":"; });
          result.appendChild(el("div", { class: "good", text: "✓ Added " + names.join(" ") + (r.pieces > 1 ? ". Type them together to show the whole emote." : "") }));
          if (r.error) result.appendChild(el("div", { class: "bad", text: "✗ Only " + names.length + " of " + r.pieces + " pieces were added: " + r.error }));
          if (r.note && r.pieces === 1) result.appendChild(el("div", { class: "muted", text: r.note }));
          addBtn.textContent = "Added"; added && added();
        })
        .catch(function (err) { result.appendChild(el("div", { class: "bad", text: "✗ " + err.message })); addBtn.disabled = false; addBtn.textContent = "Try again"; });
    } }, "Add to server");
    var stBtn = el("button", { class: "btn ghost", title: e.animated
      ? "One GIF sticker (no pieces). Long animated emotes are often over Discord's 512 KB; the desktop app can make them fit."
      : "One 320 × 320 sticker (no pieces)", onclick: function () {
      stBtn.disabled = true; stBtn.textContent = "Adding…";
      var nm = nameIn.value.trim() || e.name;
      api("POST", "/api/guilds/" + gid + "/7tv", { as: "sticker", link: e.id, name: nm.slice(0, 30), fit: fitSel.value })
        .then(function (r) {
          result.appendChild(el("div", { class: "good", text: "✓ Added the sticker " + r.sticker.name }));
          stBtn.textContent = "Sticker added"; added && added();
        })
        .catch(function (err) { result.appendChild(el("div", { class: "bad", text: "✗ " + err.message })); stBtn.disabled = false; stBtn.textContent = "Add as sticker"; });
    } }, "Add as sticker");
    dlg.appendChild(el("div", { class: "dlg-head" },
      el("img", { src: e.preview, alt: "" }),
      el("div", null, el("h3", { text: e.name }), el("div", { class: "muted small-text",
        text: e.width + "×" + e.height + (e.animated ? " · animated" : " · still") + (e.owner ? " · by " + e.owner : "") }))));
    dlg.appendChild(el("label", { class: "lbl", text: "Name (empty = " + auto + ")" }));
    dlg.appendChild(nameIn);
    if (e.pieces > 1) {
      dlg.appendChild(el("label", { class: "check" }, cut, " Cut into " + e.pieces + " pieces (wide emote, one emoji slot each)"));
    }
    dlg.appendChild(namesLine);
    dlg.appendChild(el("label", { class: "lbl", text: "Fit" }));
    dlg.appendChild(fitSel);
    dlg.appendChild(fitHelp);
    dlg.appendChild(result);
    dlg.appendChild(el("div", { class: "row end" },
      el("button", { class: "btn ghost", onclick: function () { dlg.close(); } }, "Close"), stBtn, addBtn));
    dlg.addEventListener("close", function () { dlg.remove(); });
    document.body.appendChild(dlg);
    showNames();
    dlg.showModal();
    nameIn.focus();
  }

  // ------------------------------------------------------------ server settings (Manage Server / admins)
  // current(): false once you've switched to another section (the answer is then ignored)
  function settingsView(box, gid, current) {
    current = current || function () { return true; };
    box.appendChild(el("p", { class: "muted", text: "Loading settings…" }));
    api("GET", "/api/guilds/" + gid + "/settings").then(function (d) {
      if (!current()) return;
      clear(box);
      var s = d.settings;
      var picked = { ch: new Set(s.allowed_channels), roles: new Set(s.allowed_roles) };
      var checklist = function (items, set, label, empty) {
        var filter = el("input", { type: "search", placeholder: "Filter…" });
        var list = el("div", { class: "checklist" });
        var count = el("span", { class: "faint small-text" });
        var upd = function () { count.textContent = set.size ? set.size + " picked" : empty; };
        items.forEach(function (it) {
          var cb = el("input", { type: "checkbox", checked: set.has(it.id) });
          cb.addEventListener("change", function () { if (cb.checked) set.add(it.id); else set.delete(it.id); upd(); });
          var row = el("label", { class: "ci" }, cb, label(it));
          row.dataset.name = (it.name + " " + (it.category || "")).toLowerCase();
          list.appendChild(row);
        });
        filter.addEventListener("input", function () {
          var f = filter.value.toLowerCase();
          Array.prototype.forEach.call(list.children, function (r) { r.hidden = f && r.dataset.name.indexOf(f) < 0; });
        });
        upd();
        return el("div", null, el("div", { class: "row between" }, filter, count), list);
      };
      var chanLabel = function (c) {
        var icon = c.type === 2 ? "🔊 " : c.type === 15 ? "💬 " : c.type === 5 ? "📢 " : "# ";
        return el("span", null, icon + c.name, c.category ? el("span", { class: "faint", text: "  · " + c.category }) : null);
      };
      var roleLabel = function (r) {
        var dot = el("span", { class: "rdot" });
        if (r.color) dot.style.background = "#" + r.color.toString(16).padStart(6, "0");
        return el("span", null, dot, r.name);
      };
      var logSel = el("select", null, el("option", { value: "" }, "— No log channel —"));
      d.channels.filter(function (c) { return c.can_log; }).forEach(function (c) {
        logSel.appendChild(el("option", { value: c.id }, "# " + c.name + (c.category ? "  · " + c.category : "")));
      });
      logSel.value = s.log_channel || "";
      var logOn = el("input", { type: "checkbox", checked: s.log_enabled });
      var warns = el("div");
      var b = d.bot || {};
      if (!b.in_server) warns.appendChild(el("p", { class: "bad", text: "The bot isn't in this server anymore." }));
      if (b.in_server && !b.view_audit_log) {
        warns.appendChild(el("p", { class: "warn" }, "The bot doesn't have “View Audit Log”, so changes made by hand in Discord can't be logged. ",
          el("a", { href: d.invite, target: "_blank", rel: "noopener" }, "Invite the bot again"), " to give it the new permissions."));
      }
      if (b.log_channel_ok === false) warns.appendChild(el("p", { class: "warn", text: "The bot can't post in the log channel. Give it View Channel, Send Messages and Embed Links there." }));
      if (s.log_error) warns.appendChild(el("p", { class: "bad", text: "Last problem: " + s.log_error }));
      var save = el("button", { class: "btn", onclick: function () {
        save.disabled = true; save.textContent = "Saving…";
        api("PUT", "/api/guilds/" + gid + "/settings", {
          allowed_channels: Array.from(picked.ch), allowed_roles: Array.from(picked.roles),
          log_channel: logSel.value || null, log_enabled: logOn.checked && !!logSel.value,
        }).then(function () { toast("Settings saved. They apply right away."); if (!current()) return; clear(box); settingsView(box, gid, current); })
          .catch(function (e) { toast(e.message, true); save.disabled = false; save.textContent = "Save settings"; });
      } }, "Save settings");
      box.appendChild(el("div", { class: "settings" },
        el("div", { class: "card" },
          el("h3", { text: "Allowed channels" }),
          el("p", { text: "Bot commands (/emote, /sticker) only work in these channels and their threads. Pick none to allow every channel." }),
          checklist(d.channels, picked.ch, chanLabel, "Every channel")),
        el("div", { class: "card" },
          el("h3", { text: "Allowed roles" }),
          el("p", { text: "Only members with at least one of these roles can use bot commands. Pick none to let everyone with the normal permissions use them. Administrators always can, and /emote zip and /sticker zip always need Administrator or Manage Expressions." }),
          checklist(d.roles, picked.roles, roleLabel, "Everyone")),
        el("div", { class: "card wide" },
          el("h3", { text: "Emote & sticker log" }),
          el("p", { text: "Posts a message in this channel when an emote or sticker is added, deleted or renamed, with who did it and when. Changes made in Discord itself show up within about a minute." }),
          el("div", { class: "row" }, logSel, el("label", { class: "check" }, logOn, " Turn on the log")),
          el("p", { class: "notice", text: "The bot needs “View Audit Log” in the server, and “Send Messages” and “Embed Links” in the log channel." }),
          warns)));
      box.appendChild(el("div", { class: "row end" }, save));
    }).catch(function (e) { if (!current()) return; clear(box); box.appendChild(el("p", { class: "bad", text: e.message })); });
  }

  // ------------------------------------------------------------ /export: ZIP of every emote or sticker
  // The link comes from /emote zip or /sticker zip (signed, 15 minutes). The Worker only sends the list
  // (one Discord call); this page downloads the files and makes the ZIP right here, so big servers are fine.
  function loadScript(src) {
    return new Promise(function (ok, bad) {
      if (window.JSZip) return ok();
      var s = document.createElement("script");
      s.src = src; s.onload = ok; s.onerror = function () { bad(new Error("Couldn't load the ZIP maker. Reload the page.")); };
      document.head.appendChild(s);
    });
  }

  function exporter() {
    var qs = location.search.slice(1);
    var title = el("h1", { text: "Preparing your download…" });
    var sub = el("p", { class: "muted" });
    var fill = el("div", { class: "fill" }); fill.style.width = "0%";
    var bar = el("div", { class: "bar card" }, el("div", { class: "track" }, fill));
    var log = el("div", { class: "result" });
    var again = el("button", { class: "btn", hidden: true }, "Download again");
    show(el("div", { class: "exporter" }, title, sub, bar, again, log));
    var blob = null, fileName = "";
    var save = function () {
      var a = el("a", { href: URL.createObjectURL(blob), download: fileName });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    };
    again.addEventListener("click", save);
    fetch("/api/export?" + qs, { credentials: "same-origin" }).then(function (r) {
      return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || "This link doesn't work."); return d; });
    }).then(function (d) {
      var what = d.type === "emotes" ? "emotes" : "stickers";
      title.textContent = d.guild.name;
      if (!d.items.length) { sub.textContent = "This server has no " + what + "."; bar.hidden = true; return; }
      sub.textContent = "Downloading " + d.items.length + " " + what + "…";
      return loadScript("/jszip.js").then(function () {
        var zip = new window.JSZip();
        var used = {};
        var unique = function (name, ext) {          // KEKW.png, KEKW_2.png, … (Windows ignores case)
          var base = (String(name || "").replace(/[\u0000-\u001f<>:"\/\\|?*]+/g, "_").replace(/^[ .]+|[ .]+$/g, "").slice(0, 80)) || "item";
          // CON, NUL, COM1…: Windows can't unzip a file with a device name (with any extension)
          if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(base.split(".")[0].trim())) base += "_";
          var n = base, k = 2;
          while (used[(n + "." + ext).toLowerCase()]) n = base + "_" + k++;
          used[(n + "." + ext).toLowerCase()] = true;
          return n + "." + ext;
        };
        var names = d.items.map(function (it) { return unique(it.name, it.ext); });
        var direct = true, done = 0, failed = [], gone = [], i = 0;
        // Discord's CDN (or our proxy) can say 429 "slow down" or be busy (5xx) when a big server is downloaded:
        // wait (Retry-After, at most 5 s, else 0.5 / 1 / 2 s) and try again, up to 4 times, before giving up.
        var pause = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };
        var retrying = function (doFetch, tries) {
          var attempt = function (n) {
            return doFetch().then(function (r) {
              if ((r.status === 429 || r.status >= 500) && n < tries - 1) {
                var ra = Number(r.headers.get("retry-after"));
                return pause(ra > 0 ? Math.min(5, ra) * 1000 + 100 : 500 * Math.pow(2, n)).then(function () { return attempt(n + 1); });
              }
              return r;
            });
          };
          return attempt(0);
        };
        var get = function (it) {
          var viaProxy = function () {
            return retrying(function () { return fetch("/api/export/file?" + qs + "&f=" + encodeURIComponent(it.file)); }, 3).then(function (r) {
              if (r.status === 404) { var g = new Error("gone"); g.gone = true; throw g; }
              if (!r.ok) throw new Error("HTTP " + r.status);
              return r.blob();
            });
          };
          if (!direct) return viaProxy();
          return retrying(function () { return fetch(it.url, { mode: "cors", credentials: "omit" }); }, 4).then(function (r) {
            if (!r.ok) { var e = new Error("HTTP " + r.status); e.http = true; throw e; }
            return r.blob();
          }, function () {
            direct = false;          // the browser blocked it (CORS / network): use our small proxy from now on
            return viaProxy();
          }).catch(function (e) {
            if (e && e.http) return viaProxy();   // one file Discord didn't send: try it once via the proxy, keep the rest direct
            throw e;
          });
        };
        var worker = function () {
          if (i >= d.items.length) return Promise.resolve();
          var k = i++;
          return get(d.items[k]).then(function (b) { zip.file(names[k], b); })
            .catch(function (e) { (e && e.gone ? gone : failed).push(names[k]); })   // gone: deleted since the list was made
            .then(function () {
              done++;
              fill.style.width = Math.round(done * 90 / d.items.length) + "%";
              sub.textContent = "Downloaded " + done + " of " + d.items.length + " " + what + "…";
              return worker();
            });
        };
        var workers = [];
        for (var w = 0; w < Math.min(6, d.items.length); w++) workers.push(worker());   // 6 at a time
        return Promise.all(workers).then(function () {
          sub.textContent = "Making the ZIP…";
          return zip.generateAsync({ type: "blob", compression: "STORE" }, function (m) {
            fill.style.width = (90 + Math.round(m.percent / 10)) + "%";
          });
        }).then(function (b) {
          blob = b; fileName = d.guild.file + "-" + what + ".zip";
          fill.style.width = "100%";
          var ok = d.items.length - failed.length - gone.length;
          sub.textContent = "Done: " + ok + " " + what + " in " + fileName + " (" + Math.max(1, Math.round(b.size / 1024)).toLocaleString("en-US") + " KB).";
          if (d.list_age_seconds > 20) log.appendChild(el("div", { class: "faint", text: "The list is from " + Math.round(d.list_age_seconds / 60 + 0.4) + " min ago (it's shared for 5 minutes to keep the bot fast), so very new " + what + " may be missing." }));
          if (gone.length) log.appendChild(el("div", { class: "faint", text: gone.length + " " + (gone.length === 1 ? "was" : "were") + " deleted from the server a moment ago, so " + (gone.length === 1 ? "it isn't" : "they aren't") + " in the ZIP: " + gone.slice(0, 20).join(", ") + (gone.length > 20 ? " …" : "") }));
          if (failed.length) log.appendChild(el("div", { class: "bad", text: "Couldn't download " + failed.length + ": " + failed.slice(0, 20).join(", ") + (failed.length > 20 ? " …" : "") }));
          again.hidden = false;
          save();
        });
      });
    }).catch(function (e) {
      title.textContent = "Download link problem";
      sub.textContent = e.message; sub.className = "bad"; bar.hidden = true;
    });
  }

  // ------------------------------------------------------------ changelog (website + bot)
  // Newest first. Add an entry for every change to the website or the bot that people can see.
  var WEB_CHANGES = [
    { date: "2026-12-10", title: "Safer and steadier", items: [
      ["fix", "Stronger protection for the website and the bot: tighter security headers, safer downloads from 7TV and Discord, and limits on request size."],
      ["change", "Logging in, adding emotes and other actions now have a per-minute limit, so one person can't slow the bot down for everyone. You will only notice it if you send a lot of requests very fast; wait a minute and try again."],
      ["fix", "Slash commands that Discord signed more than 5 minutes ago are refused, so an old copy of a command can't be replayed."],
    ] },
    { date: "2026-12-01", title: "More reliable downloads and adding", items: [
      ["fix", "Server ZIP downloads no longer miss files when Discord says \u201cslow down\u201d: the page waits and tries again."],
      ["fix", "ZIPs never contain names Windows can't unzip, like CON or NUL (they get a _ added)."],
      ["fix", "Adding from 7TV tries again when 7TV is busy or the download is cut off, and says clearly when 7TV or Discord is the problem."],
    ] },
    { date: "2026-12-01", title: "Sticker and download fixes", items: [
      ["fix", "Animated PNG stickers you upload stay animated (before, they could become a still picture)."],
      ["fix", "Animated WebP files get a clear message instead of quietly becoming a still sticker: turn them into a GIF first."],
      ["fix", "Animated 7TV stickers answer faster, and the page tells you up front that long ones may be too big for Discord."],
      ["fix", "Lottie stickers show a label instead of a broken picture."],
      ["fix", "Big ZIP downloads no longer stop halfway when they take longer than the link time."],
      ["fix", "Emotes deleted a moment ago are left out of the ZIP quietly, instead of showing as errors."],
      ["fix", "“Add the bot to a server” on the start page works right away, even before the page has finished loading."],
    ] },
    { date: "2026-11-30", title: "Stickers, Fit and ZIP downloads", items: [
      ["new", "Add stickers on the website: paste a 7TV link to make it a 320 × 320 sticker, or drop your own pictures. Browse 7TV has an “Add as sticker” button too."],
      ["new", "Fit: choose Fill, Stretch, Bars or Crop when you add an emote or sticker, with the same names as the desktop app. Fill only stretches a little; Bars never cuts anything off; Crop trims the edges."],
      ["new", "/emote add has a new fit: option."],
      ["new", "Download all (.zip) on the Emojis and Stickers pages, for Administrators and Manage Expressions. Emotes and stickers come in separate ZIPs."],
      ["new", "This changelog page, with a Changelog button in the top bar."],
      ["change", "/emote add no longer has a name option: it always uses the emote's name from 7TV. (On the website you can still type a name.)"],
      ["change", "ZIP download links now work for 5 minutes. To keep the bot fast when many people download at once, a server's list is shared for 5 minutes, so a brand-new emote may take a few minutes to show up in the ZIP."],
      ["change", "Server pages show a card for our desktop app, the easiest way to add many emotes at once. Press × to hide it."],
    ] },
    { date: "2026-11-30", title: "Better cutting and a new server page", items: [
      ["new", "The server page has a menu on the left, with Server settings at the top."],
      ["fix", "Long animated emotes that are cut into pieces now fit Discord's 256 KB at the full 128 px, so they stay sharp."],
      ["fix", "Every piece of a cut emote is the same size (before, one half could be smaller than the other)."],
      ["fix", "Wide emotes are no longer squashed when they're cut: the sides are see-through instead."],
      ["fix", "When a cut was asked for but couldn't be made, nothing is added and you see why. Before, one wide emote was added at the wrong size."],
      ["fix", "The top bar fits on phones, with no sideways scrolling."],
      ["fix", "Switching sections or servers quickly no longer shows the wrong page."],
      ["fix", "A server works right after you invite the bot, without waiting."],
      ["fix", "Logging out is safer: other websites can't log you out."],
      ["fix", "Website updates show up right away, not after an old copy expires."],
      ["change", "A clearer start page, and a Desktop app link in the top bar."],
    ] },
    { date: "2026-11-30", title: "Server settings, change log and Browse 7TV", items: [
      ["new", "Browse 7TV on your server's page: search, sort by Trending, Popular or New, show only animated or still emotes, and add with one click."],
      ["new", "Server settings (Administrator or Manage Server): pick the channels where bot commands work and the roles that may use them."],
      ["new", "Change log: pick a log channel and the bot posts every emote and sticker that is added, deleted or renamed, with who did it and when. Changes made in Discord itself show up within about a minute."],
      ["new", "/emote zip and /sticker zip: a private link to a ZIP of every emote or sticker in the server. The ZIP is made in your browser."],
    ] },
    { date: "2026-11-28", title: "Names and limits", items: [
      ["change", "/emote add uses the emote's 7TV name when the name is left empty or has no letters or numbers."],
      ["fix", "When you reach the hourly limit, you're told exactly how long to wait."],
    ] },
    { date: "2026-11-27", title: "Cutting wide emotes", items: [
      ["new", "Wide 7TV emotes are cut into pieces like :KEKW1: :KEKW2: on the website, and with /emote add cut:True. Still emotes too, not just animated ones."],
      ["new", "The bot is now called Emotes Downloader and uses the app's icon. Its profile shows the GitHub link, the developer and how many servers use it."],
      ["new", "The start page shows how many servers use the bot, live."],
    ] },
    { date: "2026-11-27", title: "Launch: Log in with Discord", items: [
      ["new", "Log in with Discord and see your servers. You only see servers where you can add emojis; nobody else sees yours."],
      ["new", "The public bot: invite it, then add 7TV emotes from the website or with /emote add."],
      ["new", "See every emoji and sticker and your free slots, and rename or delete them."],
      ["new", "History: see who added what, and when."],
      ["new", "Privacy Policy and Terms of Service pages."],
    ] },
  ];

  function changelog() {
    var TAG = { new: "New", fix: "Fixed", change: "Changed" };
    var fmt = function (d) {
      return new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    };
    var list = el("div", { class: "changes" });
    WEB_CHANGES.forEach(function (c) {
      var ul = el("ul");
      c.items.forEach(function (it) {
        ul.appendChild(el("li", null, el("span", { class: "ctag " + it[0], text: TAG[it[0]] || it[0] }), el("span", { text: it[1] })));
      });
      list.appendChild(el("section", { class: "card release" },
        el("div", { class: "rhead" }, el("h3", { text: c.title }), el("span", { class: "faint small-text", text: fmt(c.date) })), ul));
    });
    show(el("article", { class: "changelog" },
      el("h1", { text: "What's new" }),
      el("p", { class: "muted" }, "Updates to the website and the Discord bot. The desktop app has its own list in ",
        el("a", { href: APP_URL + "/blob/main/CHANGELOG.md", target: "_blank", rel: "noopener" }, "CHANGELOG.md"),
        " and in the app (Settings → Updates → What's new)."),
      list));
  }

  // ------------------------------------------------------------ privacy / terms
  function legal(which) {
    var P = function (t) { return el("p", { text: t }); };
    var H = function (t) { return el("h3", { text: t }); };
    if (which === "privacy") {
      show(el("article", { class: "legal" }, el("h1", { text: "Privacy Policy" }), P("Last updated: November 2026."),
        H("What we store"),
        P("When you log in with Discord we store your Discord user ID, name and avatar, and your Discord login tokens (encrypted). We use them only to show you your own servers and to check your permissions."),
        P("When you add, rename or delete an emoji or sticker with Emotes Downloader we keep a log (server ID, your user ID and name, the emoji name, when, and whether it worked) for 90 days, so server staff can see who added what."),
        P("Server settings made on the dashboard (allowed channels and roles, the log channel) are stored with the server ID until the bot is removed. If a server turns on the emote & sticker log, the bot reads that server's audit log for emoji and sticker changes and posts them in the chosen channel."),
        P("Download links (from the dashboard, /emote zip and /sticker zip) expire after 5 minutes. The ZIP is made in your browser; the files aren't stored by us."),
        H("What we don't do"),
        P("We don't read messages, we don't sell or share your data, and we don't use cookies for tracking. The only cookie is your login."),
        H("Deleting your data"),
        P("Log out to delete your login right away. Logins you don't use for 30 days are deleted automatically. To remove everything, kick the bot from your server and contact us on GitHub."),
        H("Contact"), el("p", null, el("a", { href: "https://github.com/ISdook/emotes-downloader/issues", text: "github.com/ISdook/emotes-downloader" }))));
    } else {
      show(el("article", { class: "legal" }, el("h1", { text: "Terms of Service" }), P("Last updated: November 2026."),
        H("Using Emotes Downloader"),
        P("Emotes Downloader is a free tool that adds emotes and stickers to Discord servers where you have permission to manage them. You must follow Discord's Terms of Service and Community Guidelines and only add content you're allowed to use."),
        H("No guarantees"),
        P("The service is provided as is, without warranties. It may change or stop at any time. We're not responsible for emotes added, renamed or deleted with it."),
        H("Limits"),
        P("To keep the service working for everyone, each user can add a limited number of emotes per hour, and abuse can lead to being blocked."),
        H("Contact"), el("p", null, el("a", { href: "https://github.com/ISdook/emotes-downloader/issues", text: "github.com/ISdook/emotes-downloader" }))));
    }
  }

  loadMe().then(render);
})();
