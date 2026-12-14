/**
 * Taro 替身（契约测试专用）：不发真实网络，把 request 入参记到
 * globalThis.__taroCalls，返回统一成功包裹。供 adapter-contract.test.mjs
 * 断言 selfhost 适配层发出的 /api/db spec 形状。
 */
const store = new Map();
globalThis.__taroCalls = [];

export default {
  getStorageSync(key) {
    return store.has(key) ? store.get(key) : '';
  },
  setStorageSync(key, value) {
    store.set(key, value);
  },
  removeStorageSync(key) {
    store.delete(key);
  },
  async request({ url, method = 'GET', header = {}, data }) {
    globalThis.__taroCalls.push({ url, method, header, data });
    return {
      statusCode: 200,
      data: { data: [{ id: 'row1' }], error: null, count: 7 },
      header: {},
    };
  },
  arrayBufferToBase64(buf) {
    return Buffer.from(buf).toString('base64');
  },
};
