// 尽早开始注册，让首次访问也能在点播前准备好音频分段。
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(error => console.warn('[site] 离线缓存不可用', error));
}
