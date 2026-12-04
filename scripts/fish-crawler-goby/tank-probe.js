// 把爬地虎真正放进缸里跑一遍：只建场景，读 snapshot 与截图，确认进缸数量、
// 位置、物种与错误回调。不加载聊天外壳。
import { createScene } from '../../src/scene.js';

const root = document.getElementById('root');
const logs = [];
const errors = [];
const api = createScene(root, {
  canvasLabel: 'probe',
  customFishIds: ['fish.crawler-goby'],
  onFish: n => logs.push('FISH_READY ' + n),
  onFishError: e => errors.push(String(e?.message || e)),
});

window.__api = api;
window.__logs = logs;
window.__errors = errors;
window.__snap = () => api.snapshot();
