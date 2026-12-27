const Module = require('module');

// Loaded with `mocha --require`: replaces the OS key stores, so the unit tests never read a real keychain
// and the macOS and Windows code paths can run on any platform.
const KEYCHAIN_PASSWORD = 'fixture-keychain-password';
const DPAPI_HEADER = Buffer.from([0x01, 0x00, 0x00, 0x00]); // real DPAPI blobs start with these bytes

const stubs = {
  keytar: {
    getPassword: async (service, account) =>
      service === 'Chrome Safe Storage' && account === 'Chrome' ? KEYCHAIN_PASSWORD : null,
  },
  'win-dpapi': {
    unprotectData: (blob) => {
      if (!blob.slice(0, 4).equals(DPAPI_HEADER)) {
        throw new Error('not a DPAPI blob');
      }
      return blob.slice(4);
    },
  },
};

const load = Module._load;
Module._load = function(request, ...args) {
  return stubs[request] || load.call(this, request, ...args);
};

const protectData = (data) => Buffer.concat([DPAPI_HEADER, data]);

module.exports = { KEYCHAIN_PASSWORD, protectData };
