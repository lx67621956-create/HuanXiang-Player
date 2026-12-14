/**
 * playlist.js — 播放列表管理（渲染进程用，纯数据）
 */
'use strict';

class Playlist {
  constructor() {
    this.items = [];      // { path, title, duration }
    this.index = -1;
    this.repeat = 'off';  // off | one | all
    this.shuffle = false;
    this._shuffled = [];  // 打乱后的顺序（存原索引）
  }

  get length() { return this.items.length; }
  get current() { return this.index >= 0 ? this.items[this.index] : null; }
  get hasNext() {
    if (this.repeat === 'all') return this.items.length > 0;
    if (this.shuffle) return this._shuffled.length > 0;
    return this.index < this.items.length - 1;
  }
  get hasPrev() {
    if (this.repeat === 'all') return this.items.length > 0;
    return this.index > 0;
  }

  setItems(paths) {
    this.items = (paths || []).map((p) => ({
      path: p,
      title: String(p).split(/[\\/]/).pop(),
      duration: 0,
    }));
    this.index = this.items.length ? 0 : -1;
    this._reshuffle();
  }

  add(path) {
    if (!path) return -1;
    const exists = this.items.findIndex((x) => x.path === path);
    if (exists >= 0) return exists;
    this.items.push({ path, title: String(path).split(/[\\/]/).pop(), duration: 0 });
    this._reshuffle();
    return this.items.length - 1;
  }

  addMany(paths) {
    let last = -1;
    for (const p of paths || []) last = this.add(p);
    return last;
  }

  remove(i) {
    if (i < 0 || i >= this.items.length) return;
    const oldIndex = this.index;
    this.items.splice(i, 1);
    // 只调整一次：之前是两句顺序执行，删当前项之前且当前项为末位时会双重修正错位一位
    if (i < oldIndex) {
      this.index = oldIndex - 1;
    } else if (i === oldIndex) {
      this.index = Math.min(oldIndex, this.items.length - 1);
    }
    if (this.index >= this.items.length) this.index = this.items.length - 1;
    this._reshuffle();
  }

  /** 拖拽排序：把 from 位置的项移动到 to 位置 */
  move(from, to) {
    const n = this.items.length;
    if (from < 0 || from >= n || to < 0 || to >= n || from === to) return false;
    const [it] = this.items.splice(from, 1);
    this.items.splice(to, 0, it);
    // 维护当前播放索引
    if (this.index === from) {
      this.index = to;
    } else if (from < this.index && to >= this.index) {
      this.index--;
    } else if (from > this.index && to <= this.index) {
      this.index++;
    }
    this._reshuffle();
    return true;
  }

  /** 上移 / 下移一位 */
  moveUp(i) { return this.move(i, i - 1); }
  moveDown(i) { return this.move(i, i + 1); }

  /** 按路径查找索引 */
  indexOf(path) {
    return this.items.findIndex((x) => x.path === path);
  }

  /**
   * 排序
   * @param {'name'|'mtime'|'size'|'duration'} by 排序依据
   * @param {'asc'|'desc'} dir 方向
   * @param {Object} meta 可选的元数据映射 { [path]: { mtime, size } }
   */
  sortBy(by, dir = 'asc', meta = {}) {
    if (!this.items.length) return false;

    // 记住当前播放的文件路径，排序后按路径重新定位
    const curPath = this.current ? this.current.path : null;

    const cmpStr = (a, b) =>
      String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });

    const val = (it) => {
      const m = meta[it.path] || {};
      switch (by) {
        case 'mtime': return typeof m.mtime === 'number' ? m.mtime : 0;
        case 'size':  return typeof m.size === 'number' ? m.size : 0;
        case 'duration': return typeof it.duration === 'number' ? it.duration : 0;
        case 'name':
        default: return it.title || String(it.path).split(/[\\/]/).pop();
      }
    };

    const sign = dir === 'desc' ? -1 : 1;
    this.items.sort((a, b) => {
      const va = val(a), vb = val(b);
      if (by === 'name') return sign * cmpStr(va, vb);
      if (va === vb) return sign * cmpStr(a.title, b.title);
      return sign * (va - vb);
    });

    // 重新定位当前播放项
    if (curPath) {
      const ni = this.items.findIndex((x) => x.path === curPath);
      if (ni >= 0) this.index = ni;
    }
    this._reshuffle();
    return true;
  }

  /** 把当前项移到最前（「把这首提到最前」）*/
  moveCurrentToTop() {
    if (this.index <= 0) return false;
    return this.move(this.index, 0);
  }

  clear() {
    this.items = [];
    this.index = -1;
    this._shuffled = [];
  }

  select(i) {
    if (i < 0 || i >= this.items.length) return null;
    this.index = i;
    return this.items[i];
  }

  _reshuffle() {
    const idx = this.items.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    this._shuffled = idx;
  }

  next() {
    if (!this.items.length) return null;
    if (this.repeat === 'one') return this.items[this.index];
    if (this.shuffle) {
      // 在打乱序列里找下一个
      const pos = this._shuffled.indexOf(this.index);
      const np = (pos + 1) % this._shuffled.length;
      if (np === 0 && this.repeat !== 'all') return null;
      this.index = this._shuffled[np];
      return this.items[this.index];
    }
    if (this.index < this.items.length - 1) {
      this.index++;
      return this.items[this.index];
    }
    if (this.repeat === 'all') {
      this.index = 0;
      return this.items[0];
    }
    return null;
  }

  prev() {
    if (!this.items.length) return null;
    if (this.repeat === 'one') return this.items[this.index];
    if (this.shuffle) {
      const pos = this._shuffled.indexOf(this.index);
      const np = (pos - 1 + this._shuffled.length) % this._shuffled.length;
      if (np === this._shuffled.length - 1 && this.repeat !== 'all') return null;
      this.index = this._shuffled[np];
      return this.items[this.index];
    }
    if (this.index > 0) {
      this.index--;
      return this.items[this.index];
    }
    if (this.repeat === 'all') {
      this.index = this.items.length - 1;
      return this.items[this.index];
    }
    return null;
  }

  setDuration(i, sec) {
    if (this.items[i]) this.items[i].duration = sec;
  }

  toJSON() {
    return { items: this.items, index: this.index, repeat: this.repeat, shuffle: this.shuffle };
  }

  static fromJSON(obj) {
    const p = new Playlist();
    if (!obj) return p;
    p.items = Array.isArray(obj.items) ? obj.items : [];
    p.index = typeof obj.index === 'number' ? obj.index : -1;
    p.repeat = obj.repeat || 'off';
    p.shuffle = !!obj.shuffle;
    p._reshuffle();
    return p;
  }
}

window.Playlist = Playlist;
