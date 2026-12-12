(function () {
  if (window.__recInstalled) return;
  window.__recInstalled = true;

  var S = (window.__recState = {
    phase: 'init',
    tracks: 0,
    chunks: 0,
    startedAt: null,
    err: null,
    url: location.href,
    mode: null,
    ctxState: null,
    muted: null,
    taps: 0,
    retries: 0
  });

  var recorder = null;
  var currentStream = null;
  var idx = 0;
  var started = false;
  var tapCtx = null;
  var tapDest = null;
  var tapNodes = [];
  var origConnect = null;
  var lastChunkAt = 0;

  function blobToBase64(blob, cb) {
    try {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || '');
        cb(s.indexOf(',') >= 0 ? s.split(',')[1] : s);
      };
      fr.onerror = function () { cb(''); };
      fr.readAsDataURL(blob);
    } catch (e) { cb(''); }
  }

  function startRec(stream, mode) {
    if (!stream || !stream.getAudioTracks || stream.getAudioTracks().length === 0) {
      S.err = 'stream has no audio track (' + mode + ')';
      return;
    }
    try {
      if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (e) {} }
      var opts = { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 256000 };
      try {
        recorder = new MediaRecorder(stream, opts);
      } catch (e1) {
        recorder = new MediaRecorder(stream);
      }
      currentStream = stream;
      recorder.ondataavailable = function (ev) {
        if (!ev.data || ev.data.size === 0) return;
        idx++;
        S.chunks = idx;
        S.lastChunkAt = Date.now();
        lastChunkAt = Date.now();
        var n = idx;
        blobToBase64(ev.data, function (x) {
          if (!x) return;
          try { if (window.__deliverChunk) window.__deliverChunk(x, n); } catch (e) { S.err = String(e); }
        });
      };
      recorder.onerror = function (e) { S.err = String((e && e.error) || e); };
      recorder.start(20000);
      S.phase = 'recording';
      S.mode = mode;
      if (!S.startedAt) S.startedAt = Date.now();
    } catch (e) {
      S.err = 'startRec:' + (e && e.message ? e.message : e);
    }
  }

  function ensureTap(ctx, node) {
    try {
      if (tapCtx !== ctx) {
        tapCtx = ctx;
        tapDest = ctx.createMediaStreamDestination();
        S.ctxState = ctx.state;
        try { ctx.resume(); } catch (e) {}
      }
      if (node) {
        try { origConnect.call(node, tapDest); S.taps++; } catch (e) {}
      }
      if (!started && tapDest) {
        started = true;
        startRec(tapDest.stream, 'tap');
      }
    } catch (e) {
      S.err = 'tap:' + (e && e.message ? e.message : e);
    }
  }

  try {
    var ACTX = window.AudioContext || window.webkitAudioContext;
    if (ACTX && window.AudioNode) {
      origConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (dest) {
        var r = origConnect.apply(this, arguments);
        try {
          if (dest && this.context && dest === this.context.destination) {
            tapNodes.push(this);
            ensureTap(this.context, this);
          }
        } catch (e) {}
        return r;
      };
    }
  } catch (e) {
    S.err = 'hook:' + (e && e.message ? e.message : e);
  }

  // 自动修复：静音时依次尝试多种取音策略
  window.__repairAudio = function () {
    var tried = [];
    S.repairCount = (S.repairCount || 0) + 1;

    try {
      // 策略1：把所有已知 tap 节点重新接到新的 dest 并重启录制
      if (tapCtx && tapNodes.length) {
        var d2 = tapCtx.createMediaStreamDestination();
        var ok = 0;
        for (var i = 0; i < tapNodes.length; i++) {
          try { origConnect.call(tapNodes[i], d2); ok++; } catch (e) {}
        }
        if (ok > 0) {
          tapDest = d2;
          tried.push('retap:' + ok);
          startRec(d2.stream, 'repair-retap');
        }
      }
    } catch (e) { tried.push('retapErr:' + e.message); }

    try {
      // 策略2：从页面 media 元素抓 captureStream
      var els = document.querySelectorAll('audio,video');
      var got = 0;
      for (var j = 0; j < els.length; j++) {
        try {
          var s = els[j].captureStream ? els[j].captureStream() : null;
          if (s && s.getAudioTracks().length) {
            fromTrack(s.getAudioTracks()[0]);
            got++;
            break;
          }
        } catch (e) {}
      }
      tried.push('media:' + got);
    } catch (e) { tried.push('mediaErr:' + e.message); }

    try {
      // 策略3：重新 resume 所有 AudioContext
      if (tapCtx) { try { tapCtx.resume(); } catch (e) {} }
      tried.push('ctx=' + (tapCtx ? tapCtx.state : 'none'));
    } catch (e) {}

    S.lastRepair = tried.join('|');
    return S.lastRepair;
  };

  function fromTrack(track) {
    var tid = String((track && track.id) || '');
    // 同一条 track 的重复事件直接忽略
    if (S.trackHandled && S.curTrackId === tid) return;
    // 主播断流重连 / 换音源时会来一条新的 audio track：
    // 旧 track 不会触发 ended，它只是变成静音，而旧逻辑 S.trackHandled=true 会把新 track 丢掉，
    // 结果就是录到中途以后全程无声（2026-12-13 实测 tracks 1→2 后 643KB 分片骤降成 4.7KB）。
    var switching = started && S.chunks > 0 && S.curTrackId && S.curTrackId !== tid;
    if (switching && (S.trackSwitch || 0) >= 6) return; // 防来回抖
    S.trackHandled = true;
    S.curTrackId = tid;
    if (switching) {
      S.trackSwitch = (S.trackSwitch || 0) + 1;
      console.log('[rec] new audio track, switching to ' + tid);
    }
    try { if (track.muted) S.muted = true; } catch (e) {}
    try {
      // 关键：先把远端音轨挂到 <audio> 上播放，否则浏览器不会消费它，track 会一直 muted
      var oldSink = document.getElementById('__rec_sink');
      if (oldSink) {
        try { oldSink.pause(); oldSink.srcObject = null; oldSink.remove(); } catch (e) {}
      }
      var ms0 = new MediaStream([track]);
      var el = document.createElement('audio');
      el.id = '__rec_sink';
      el.srcObject = ms0;
      el.autoplay = true;
      el.muted = false;
      el.volume = 1.0;
      el.style.display = 'none';
      (document.body || document.documentElement).appendChild(el);
      var p = el.play();
      if (p && p.catch) p.catch(function (e) { S.err = 'play:' + e.message; });

      var AC2 = window.AudioContext || window.webkitAudioContext;
      var ctx = new AC2();
      var src = ctx.createMediaStreamSource(ms0);
      var dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      try { ctx.resume(); } catch (e) {}
      S.ctxState = ctx.state;
      S.sinkEl = true;
      started = true;
      startRec(dest.stream, 'track-ctx');
    } catch (e) {
      S.err = 'trackCtx:' + (e && e.message ? e.message : e);
    }
  }

  var seenTrackIds = {};
  var OrigPC = window.RTCPeerConnection;
  if (OrigPC) {
    var Wrapped = function (cfg, cons) {
      var pc = new OrigPC(cfg, cons);
      try {
        pc.addEventListener('track', function (e) {
          if (!e.track || e.track.kind !== 'audio') return;
          var tid = String(e.track.id || '');
          if (tid && seenTrackIds[tid]) return;
          if (tid) seenTrackIds[tid] = true;
          if (S.tracks > 8) return; // 防重复触发导致递归爆炸
          S.tracks++;
          var tr = e.track;
          // 音轨可能因为主播断流重连而失效，监听并重新抓取
          try {
            tr.addEventListener('ended', function () {
              S.trackEnded = (S.trackEnded || 0) + 1;
              console.log('[rec] track ended, will re-capture');
              S.trackHandled = false;
            });
            tr.addEventListener('mute', function () {
              S.trackMuted = (S.trackMuted || 0) + 1;
              console.log('[rec] track muted');
            });
            tr.addEventListener('unmute', function () {
              S.trackMuted = 0;
              console.log('[rec] track unmuted');
            });
          } catch (err) {}
          fromTrack(tr);
        });
      } catch (err) {}
      return pc;
    };
    Wrapped.prototype = OrigPC.prototype;
    try { Object.setPrototypeOf(Wrapped, OrigPC); } catch (e) {}
    window.RTCPeerConnection = Wrapped;
  }

  try {
    var desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    if (desc && desc.set) {
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        get: desc.get,
        set: function (v) {
          desc.set.call(this, v);
          try {
            if (v && v.getAudioTracks && v.getAudioTracks().length) fromTrack(v.getAudioTracks()[0]);
          } catch (e) {}
        }
      });
    }
  } catch (e) {}

  window.__stopRec = function () {
    try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (e) {}
    S.phase = 'stopped';
  };

  // 自动入场：页面主线程内轮询点掉「参加ルール」弹窗；点完确认播放器出现，没出现就重试
  (function autoEnter() {
    var tries = 0;
    var lastClick = 0;
    var timer = setInterval(function () {
      tries++;
      try {
        var media = document.querySelectorAll('audio,video').length;
        S.mediaCount = media;
        if (S.entered && media > 0) {
          S.enterState = 'in-room';
          clearInterval(timer);
          return;
        }
        if (tries > 90) {
          S.enterState = S.entered ? 'no-media' : 'no-button';
          clearInterval(timer);
          return;
        }
        // 已点过但 12 秒还没播放器，允许再点一次
        if (S.entered && Date.now() - lastClick > 12000) S.entered = false;

        if (!S.entered) {
          var btns = document.querySelectorAll('button');
          for (var i = 0; i < btns.length; i++) {
            var t = btns[i].innerText || '';
            if (/確認して配信に参加する|配信に参加する|参加する|入室/.test(t)) {
              btns[i].click();
              S.entered = true;
              S.enterText = t.trim().slice(0, 30);
              S.enterAt = tries;
              S.enterAtMs = Date.now(); // 入场时刻（毫秒），用于精确裁掉录屏开头的空白段
              lastClick = Date.now();
              return;
            }
          }
          S.enterState = 'waiting:' + tries;
        }
      } catch (e) {
        S.err = 'enter:' + e.message;
      }
    }, 1000);
  })();
  // 自检：若长时间没有任何音频分片，尝试重建录制器
  setInterval(function () {
    if (!started) return;
    if (S.chunks === 0 && S.startedAt && Date.now() - S.startedAt > 45000 && S.retries < 3) {
      S.retries++;
      var s = tapDest && tapDest.stream ? tapDest.stream : currentStream;
      S.err = 'retry#' + S.retries;
      startRec(s, (S.mode || 'retry') + '+retry');
    }
  }, 10000);

  // 无 MediaStream 时的兜底：从页面 audio/video 元素抓音轨
  setInterval(function () {
    if (started && S.chunks > 0) return;
    var els = document.querySelectorAll('audio,video');
    for (var i = 0; i < els.length; i++) {
      try {
        var s = els[i].captureStream ? els[i].captureStream() : null;
        if (s && s.getAudioTracks().length > 0) { fromTrack(s.getAudioTracks()[0]); return; }
      } catch (e) {}
    }
  }, 5000);
})();
