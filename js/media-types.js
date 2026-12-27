'use strict';

(() => {
  const VIDEO_EXTENSIONS = new Set([
    '3gp', 'avi', 'flv', 'm2ts', 'm4v', 'mkv', 'mov', 'mp4', 'mpeg',
    'mpg', 'mts', 'ts', 'webm', 'wmv',
  ]);

  window.SlimTrimMediaTypes = Object.freeze({
    isVideoFile(file) {
      if (!file || (file.type || '').startsWith('audio/')) return false;
      if ((file.type || '').startsWith('video/')) return true;
      const extension = (file.name || '').split('.').pop().toLowerCase();
      return VIDEO_EXTENSIONS.has(extension);
    },
    audioFileName(fileName) {
      const baseName = (fileName || 'video').replace(/\.[^.]+$/, '');
      return baseName + '-audio.wav';
    },
  });
})();
