// Firebase web configuration for the AeroGPS website (project "aer0gps").
//
// Fill in apiKey and appId: Firebase console → Project settings → General → Your apps →
// "Add app" → Web (</>) → register "AeroGPS web" → copy the values from the firebaseConfig
// shown there. These values identify the project; they are not secrets (access to data is
// controlled by firestore.rules).
export const firebaseConfig = {
  apiKey: "AIzaSyDyVrss7u8bFKLMwTD_E9cPxru_J_liVD4",
  // Sign-in runs through our own domain (Apache passes /__/auth/ and /__/firebase/ on to
  // aer0gps.firebaseapp.com, see server/apache-aerogps-api.conf). Phones' browsers keep each
  // site's storage apart, so a sign-in domain other than the site itself fails there.
  authDomain: /(^|\.)aerogps\.site$/.test(location.hostname) ? location.hostname : "aer0gps.firebaseapp.com",
  projectId: "aer0gps",
  storageBucket: "aer0gps.firebasestorage.app",
  messagingSenderId: "479749620453",
  appId: "1:479749620453:web:25c3d19208f2a6e2d3ca0c",
};
