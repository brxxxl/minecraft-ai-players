'use strict';
// Signs an AI player's Microsoft account in, for a server with online-mode=true: node login.js, with MC_NAME and MC_AUTH_DIR set by
// ai_player.py --login-minecraft. Microsoft's page asks for the password, never this program; only the tokens stay, in MC_AUTH_DIR.
const { Authflow, Titles } = require('prismarine-auth');

const name = process.env.MC_NAME;
const flow = new Authflow(name, process.env.MC_AUTH_DIR, { authTitle: Titles.MinecraftNintendoSwitch, deviceType: 'Nintendo', flow: 'live' },
  (code) => console.log(`Open ${code.verification_uri} and type the code ${code.user_code}. Sign in with the account of ${name}, not with your own.`));
flow.getMinecraftJavaToken({ fetchProfile: true }).then(({ profile }) => {
  if (!profile || !profile.name) throw new Error('this account has no Minecraft: Java Edition profile');
  if (profile.name.toLowerCase() !== name.toLowerCase()) throw new Error(`this account plays as ${profile.name}: put that name in "player" of config.json and in ai-players of the plugin, then sign in again`);
  console.log(`Signed in as ${profile.name}.`);
  process.exit(0);
}).catch((e) => { console.error(`Not signed in: ${e.message}`); process.exit(1); });
