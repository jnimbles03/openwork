import os from "node:os";

const paths = {
  userData: process.env.OPENWORK_ELECTRON_USERDATA || "",
  home: process.env.HOME || os.homedir(),
  appData: process.env.XDG_CONFIG_HOME || "",
  exe: process.execPath,
  temp: os.tmpdir(),
};

export const ipcHandlers = new Map();

export const app = {
  setName() {},
  setPath(name, value) {
    paths[name] = value;
  },
  getPath(name) {
    const value = paths[name];
    if (!value) throw new Error(`Electron mock has no path for ${name}`);
    return value;
  },
  getVersion() {
    return "0.0.0-test";
  },
  isPackaged: false,
  commandLine: {
    appendSwitch() {},
  },
  requestSingleInstanceLock() {
    return false;
  },
  quit() {},
  exit() {},
  relaunch() {},
  on() {},
  once() {},
  whenReady() {
    return Promise.resolve();
  },
};

export const ipcMain = {
  handle(channel, handler) {
    ipcHandlers.set(channel, handler);
  },
  on() {},
  once() {},
  removeHandler(channel) {
    ipcHandlers.delete(channel);
  },
};

export const nativeImage = {
  createFromPath() {
    return { isEmpty: () => true };
  },
};

export const BrowserWindow = {
  fromWebContents() {
    return null;
  },
  getAllWindows() {
    return [];
  },
};

export const dialog = {
  async showOpenDialog() {
    return { canceled: true, filePaths: [] };
  },
  async showSaveDialog() {
    return { canceled: true, filePath: "" };
  },
};

export const shell = {
  async openExternal() {},
  async openPath() {
    return "";
  },
  showItemInFolder() {},
};
