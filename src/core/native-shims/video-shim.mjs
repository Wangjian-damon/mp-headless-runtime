import {
  parseAttrNumber,
  walkAstNodes,
  findNodeByTagAndId,
  dispatchNativeNodeEvent,
  resolveRichTagProp
} from './common.mjs';

/**
 * 3. Enhanced VideoContext Playback State Machine Shim
 */
export function installVideoShim(session) {
  const videoRegistry = new Map();
  session.__mpVideoRegistry = videoRegistry;
  const activeIntervals = new Set();

  const stopTimer = (state) => {
    if (state.timer) {
      clearInterval(state.timer);
      activeIntervals.delete(state.timer);
      state.timer = null;
    }
  };

  session.__mpNativeCleanupFns.push(() => {
    for (const state of videoRegistry.values()) stopTimer(state);
    for (const iv of activeIntervals) clearInterval(iv);
    activeIntervals.clear();
  });

  function resolveVideoNode(videoId) {
    const rendered = session.renderCurrentPage?.();
    return rendered?.root ? findNodeByTagAndId(rendered.root, 'video', videoId) : null;
  }

  function getOrCreateVideoState(videoId) {
    const node = resolveVideoNode(videoId);
    const attribs = node?.attribs || {};
    let state = videoRegistry.get(videoId);
    const attrDuration = parseAttrNumber(attribs.duration) ?? parseAttrNumber(attribs['data-duration']);
    const attrInitialTime = parseAttrNumber(attribs['initial-time']);
    if (!state) {
      state = {
        videoId,
        src: attribs.src || '',
        poster: attribs.poster || '',
        paused: attribs.autoplay !== 'true' && attribs.autoplay !== '',
        ended: false,
        currentTime: attrInitialTime ?? 0,
        duration: attrDuration ?? 60,
        playbackRate: 1,
        fullScreen: false,
        direction: 0,
        loop: attribs.loop === 'true' || attribs.loop === '',
        muted: attribs.muted === 'true' || attribs.muted === '',
        controls: attribs.controls !== 'false',
        statusBarVisible: true,
        danmuList: [],
        timer: null
      };
      videoRegistry.set(videoId, state);
    } else {
      if (attribs.src) state.src = attribs.src;
      if (attribs.poster) state.poster = attribs.poster;
      if (attrDuration !== null) state.duration = attrDuration;
    }
    return { state, node };
  }

  session.__getAllVideoSnapshots = () => {
    const rendered = session.renderCurrentPage?.();
    const out = {};
    if (rendered?.root) {
      let autoIdx = 0;
      walkAstNodes(rendered.root, (node) => {
        if (node.type === 'tag' && String(node.name || '').toLowerCase() === 'video') {
          const vid = node.attribs?.id || `__video_${autoIdx++}`;
          const { state } = getOrCreateVideoState(vid);
          out[vid] = {
            videoId: state.videoId,
            src: state.src,
            poster: state.poster,
            paused: state.paused,
            ended: state.ended,
            currentTime: Math.round(state.currentTime * 100) / 100,
            duration: state.duration,
            playbackRate: state.playbackRate,
            fullScreen: state.fullScreen,
            danmuList: state.danmuList.slice(-6)
          };
        }
      });
    }
    for (const [vid, state] of videoRegistry.entries()) {
      if (!out[vid]) {
        out[vid] = {
          videoId: state.videoId,
          src: state.src,
          poster: state.poster,
          paused: state.paused,
          ended: state.ended,
          currentTime: Math.round(state.currentTime * 100) / 100,
          duration: state.duration,
          playbackRate: state.playbackRate,
          fullScreen: state.fullScreen,
          danmuList: state.danmuList.slice(-6)
        };
      }
    }
    return out;
  };

  if (typeof session.createVideoContext === 'function' && !session.__enhancedVideoPatched) {
    session.createVideoContext = (videoId) => {
      const id = String(videoId || 'video');
      getOrCreateVideoState(id);

      const emit = (eventName, detail) => {
        const node = resolveVideoNode(id);
        dispatchNativeNodeEvent(session, node, eventName, detail);
      };

      const startPlaybackLoop = (state) => {
        stopTimer(state);
        const stepSec = 0.25;
        const timer = setInterval(() => {
          if (session.isClosed || state.paused) {
            stopTimer(state);
            return;
          }
          state.currentTime = Math.min(state.duration, state.currentTime + stepSec * state.playbackRate);
          emit('timeupdate', {
            currentTime: Math.round(state.currentTime * 100) / 100,
            duration: state.duration
          });
          if (state.currentTime >= state.duration) {
            if (state.loop) {
              state.currentTime = 0;
            } else {
              state.paused = true;
              state.ended = true;
              stopTimer(state);
              emit('ended', {});
            }
          }
        }, 100);
        if (typeof timer.unref === 'function') timer.unref();
        state.timer = timer;
        activeIntervals.add(timer);
      };

      return {
        play() {
          const { state } = getOrCreateVideoState(id);
          if (state.ended || state.currentTime >= state.duration) state.currentTime = 0;
          state.paused = false;
          state.ended = false;
          session.__bumpRenderEpoch?.();
          emit('play', { currentTime: state.currentTime, duration: state.duration });
          startPlaybackLoop(state);
        },
        pause() {
          const { state } = getOrCreateVideoState(id);
          state.paused = true;
          stopTimer(state);
          session.__bumpRenderEpoch?.();
          emit('pause', { currentTime: Math.round(state.currentTime * 100) / 100, duration: state.duration });
        },
        stop() {
          const { state } = getOrCreateVideoState(id);
          state.paused = true;
          state.ended = false;
          state.currentTime = 0;
          stopTimer(state);
          session.__bumpRenderEpoch?.();
          emit('pause', { currentTime: 0, duration: state.duration });
        },
        seek(position) {
          const { state } = getOrCreateVideoState(id);
          const next = Number.isFinite(Number(position)) ? Math.max(0, Math.min(state.duration, Number(position))) : 0;
          state.currentTime = next;
          state.ended = next >= state.duration;
          session.__bumpRenderEpoch?.();
          emit('seekcomplete', { position: next });
          emit('timeupdate', { currentTime: next, duration: state.duration });
          if (state.ended) {
            state.paused = true;
            stopTimer(state);
            emit('ended', {});
          }
        },
        playbackRate(rate) {
          const { state } = getOrCreateVideoState(id);
          const n = Number(rate);
          if (Number.isFinite(n) && n > 0) {
            state.playbackRate = n;
            session.__bumpRenderEpoch?.();
          }
        },
        requestFullScreen(opt = {}) {
          const { state } = getOrCreateVideoState(id);
          state.fullScreen = true;
          state.direction = typeof opt.direction === 'number' ? opt.direction : 90;
          session.__bumpRenderEpoch?.();
          emit('fullscreenchange', { fullScreen: true, direction: state.direction === 0 ? 'vertical' : 'horizontal' });
        },
        exitFullScreen() {
          const { state } = getOrCreateVideoState(id);
          state.fullScreen = false;
          session.__bumpRenderEpoch?.();
          emit('fullscreenchange', { fullScreen: false, direction: 'vertical' });
        },
        sendDanmu(data = {}) {
          const { state } = getOrCreateVideoState(id);
          if (data && data.text) {
            state.danmuList.push({
              text: String(data.text),
              color: String(data.color || '#ffffff'),
              time: Math.round(state.currentTime * 100) / 100
            });
            session.__bumpRenderEpoch?.();
          }
        },
        showStatusBar() {
          const { state } = getOrCreateVideoState(id);
          state.statusBarVisible = true;
        },
        hideStatusBar() {
          const { state } = getOrCreateVideoState(id);
          state.statusBarVisible = false;
        },
        exitPictureInPicture: () => Promise.resolve({ errMsg: 'exitPictureInPicture:ok' }),
        exitBackgroundPlayback() {},
        __getState: () => ({ ...getOrCreateVideoState(id).state, timer: undefined })
      };
    };
    session.__enhancedVideoPatched = true;
  }
}
