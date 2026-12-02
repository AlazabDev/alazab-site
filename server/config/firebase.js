const admin = require('firebase-admin');
const { getApps, initializeApp, cert } = require('firebase-admin/app');
const path = require('path');
const fs = require('fs');

const serviceAccountPath = path.join(__dirname, 'firebase-adminsdk.json');

if (!getApps().length) {
  if (fs.existsSync(serviceAccountPath)) {
    const serviceAccount = require(serviceAccountPath);
    initializeApp({
      credential: cert(serviceAccount),
    });
    console.log('✅ Firebase Admin initialized successfully');
  } else {
    console.warn('⚠️ Firebase serviceAccount file not found at:', serviceAccountPath);
  }
}

module.exports = admin;
