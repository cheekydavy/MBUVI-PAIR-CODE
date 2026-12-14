const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { makeid } = require('./id');

const {
  default: Mbuvi_Tech,
  useMultiFileAuthState,
  delay,
  makeCacheableSignalKeyStore,
  Browsers,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  proto,
} = require('@whiskeysockets/baileys');

const router = express.Router();
const sessionDir = path.join(__dirname, "temp");

function removeFile(filePath) {
  if (fs.existsSync(filePath)) fs.rmSync(filePath, { recursive: true, force: true });
}

router.get('/', async (req, res) => {
  const id = makeid();
  const num = (req.query.number || '').replace(/[^0-9]/g, '');
  const tempDir = path.join(sessionDir, id);
  let responseSent = false;
  let sessionCleanedUp = false;
  let sessionSent = false;
  let pairingCodeRequested = false;
  let connectionOpenHandled = false;
  let reconnectAttempts = 0;
  let currentSock = null;

  if (!num || num.length < 7) {
    return res.status(400).json({ code: 'Please provide a valid phone number.' });
  }

  async function cleanUpSession() {
    if (!sessionCleanedUp) {
      try { removeFile(tempDir); } catch (e) { console.error("Cleanup error:", e); }
      sessionCleanedUp = true;
    }
    if (currentSock?.ws) {
      try { currentSock.ws.close(); } catch {}
    }
  }

  async function startPairing() {
    try {
      let version;
      try {
        version = (await fetchLatestBaileysVersion()).version;
        if (!Array.isArray(version) || version.length < 3) throw new Error('bad version');
      } catch {
        version = [2, 3000, 1057620564];
        console.log('⚠️ Version fetch failed, using fallback:', version.join('.'));
      }

      const { state, saveCreds } = await useMultiFileAuthState(tempDir);

      const sock = Mbuvi_Tech({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        browser: Browsers.android('Chrome'),
        syncFullHistory: false,
        generateHighQualityLinkPreview: true,
        shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
        getMessage: async () => undefined,
        markOnlineOnConnect: false,
        connectTimeoutMs: 120000,
        keepAliveIntervalMs: 30000,
        emitOwnEvents: true,
        fireInitQueries: true,
        defaultQueryTimeoutMs: 60000,
        retryRequestDelayMs: 2000,
        transactionOpts: {
          maxCommitRetries: 10,
          delayBetweenTriesMs: 3000
        }
      });

      currentSock = sock;
      sock.ev.on('creds.update', saveCreds);

      if (!state.creds.registered && !pairingCodeRequested) {
        pairingCodeRequested = true;
        await delay(3000);
        console.log(`[Pair] Requesting WhatsApp pairing code for number ending ${num.slice(-4)} (push notification requested; online presence disabled).`);
        const code = await sock.requestPairingCode(num);
        await saveCreds();
        console.log(`[Pair] WhatsApp acknowledged the pairing-code request for number ending ${num.slice(-4)}.`);
        if (!responseSent && !res.headersSent) {
          res.json({ code });
          responseSent = true;
        }
      }

      sock.ev.on('connection.update', async (update) => {
        if (sock !== currentSock || sessionCleanedUp) return;
        const { connection, lastDisconnect } = update;

        if (connection) {
          console.log(`[Pair] WhatsApp connection state=${connection} registered=${!!state.creds.registered} codeRequested=${pairingCodeRequested}`);
        }

        if (connection === 'open') {
          if (connectionOpenHandled) return;
          connectionOpenHandled = true;
          sessionSent = true;
          console.log('✅ Mbuvi-MD successfully connected to WhatsApp.');

          const userJid = sock.user.id.includes(':')
            ? sock.user.id.split(':')[0] + '@s.whatsapp.net'
            : sock.user.id;

          try {
            await sock.sendMessage(userJid, {
              text: `◈━━━━━━━━━━━◈
│❒ Hello! 👋 You're now connected to Mbuvi-MD.

│❒ Please wait a moment while we generate your session ID. It will be sent shortly... 🙂
◈━━━━━━━━━━━◈`
            });
          } catch {}

          await delay(5000);
          await saveCreds();
          await delay(2000);

          const credsPath = path.join(tempDir, "creds.json");
          let sessionData = null;
          let attempts = 0;
          const maxAttempts = 10;

          while (attempts < maxAttempts && !sessionData) {
            try {
              if (fs.existsSync(credsPath)) {
                const data = fs.readFileSync(credsPath);
                if (data && data.length > 100) {
                  sessionData = data;
                  console.log(`✅ Session data found (${data.length} bytes) on attempt ${attempts + 1}`);
                  break;
                } else {
                  console.log(`⚠️ Session file too small: ${data?.length || 0} bytes`);
                }
              } else {
                console.log(`⚠️ Session file not found yet, attempt ${attempts + 1}/${maxAttempts}`);
              }
              await delay(3000);
              attempts++;
            } catch (readError) {
              console.error("Read attempt error:", readError);
              await delay(3000);
              attempts++;
            }
          }

          if (!sessionData) {
            console.error("Failed to read session data after all attempts");
            try { await sock.sendMessage(userJid, { text: "Failed to generate session. Please try again." }); } catch {}
            await cleanUpSession();
            return;
          }

          const base64 = Buffer.from(sessionData).toString('base64');

          try {
            console.log('📤 Sending session data to user...');
            const sessionMsg = await generateWAMessageFromContent(userJid, proto.Message.fromObject({
              interactiveMessage: {
                body: { text: base64 },
                footer: { text: '' },
                nativeFlowMessage: {
                  messageVersion: 1,
                  buttons: [{
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({
                      display_text: 'Copy Session ID',
                      copy_code: base64,
                    }),
                  }],
                  messageParamsJson: '',
                },
              },
            }), { userJid: sock.user.id });
            await sock.relayMessage(userJid, sessionMsg.message, {
              messageId: sessionMsg.key.id,
            });

            await delay(3000);

            await sock.sendMessage(userJid, {
              text: `◈━━━━━━━━━━━◈
SESSION CONNECTED

│❒ The long code above is your Session ID. Please copy and store it safely, as you'll need it to deploy your Mbuvi-MD bot! 🔐

│❒ Need help? Reach out to us:

『••• Visit For Help •••』

> Owner:
https://wa.me/254746440595

> WaChannel:
https://whatsapp.com/channel/0029VbCKkVc7z4kh02WGqF0m

> Instagram:
https://www.instagram.com/_mbuvi

> BotRepo:
https://github.com/cheekydavy/Mbuvimd-db

│❒ Don't forget to give a ⭐ to our repo and fork it to stay updated! :)
◈━━━━━━━━━━━◈`
            });

            await delay(5000);
            await cleanUpSession();
          } catch (sendError) {
            console.error("Error sending session:", sendError);
            await cleanUpSession();
          }

        } else if (connection === 'close') {
          if (sessionSent) return;
          const disconnectError = lastDisconnect?.error;
          const statusCode = disconnectError?.output?.statusCode ?? disconnectError?.statusCode;
          if (statusCode === 401) {
            let pairedOnDisk = false;
            try {
              const credsPath = path.join(tempDir, 'creds.json');
              if (fs.existsSync(credsPath)) {
                const diskCreds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
                pairedOnDisk = !!(diskCreds.me || diskCreds.registered);
              }
            } catch {}

            if (!pairedOnDisk && !responseSent) {
              console.log('❌ Pairing connection rejected before WhatsApp accepted the code request.');
              await cleanUpSession();
              return;
            }
            if (!pairedOnDisk && reconnectAttempts >= 2) {
              console.log('❌ Pairing connection remained unauthorized after retries.');
              await cleanUpSession();
              return;
            }
            console.log(`[Pair] Late 401 after pairing code request (saved credentials ${pairedOnDisk ? 'found' : 'not yet found'}); preserving session and reconnecting.`);
          }
          if (reconnectAttempts >= 8) {
            console.error(`[Pair] Reconnect limit reached after ${reconnectAttempts} attempts (status=${statusCode ?? 'unknown'}).`);
            await cleanUpSession();
            return;
          }
          reconnectAttempts += 1;
          console.log(`[Pair] Connection closed (status=${statusCode ?? 'unknown'}); reconnecting with saved auth state, attempt ${reconnectAttempts}/8. Pairing code will not be requested again.`);
          await delay(3000);
          await startPairing();
        }
      });

    } catch (err) {
      console.error('❌ Error during pairing:', err);
      await cleanUpSession();
      if (!responseSent && !res.headersSent) {
        res.status(500).json({ code: 'Service Unavailable. Please try again.' });
        responseSent = true;
      }
    }
  }

  const timeoutPromise = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Pairing process timeout")), 420000);
  });

  try {
    await Promise.race([startPairing(), timeoutPromise]);
  } catch (finalError) {
    console.error("Final error:", finalError);
    await cleanUpSession();
    if (!responseSent && !res.headersSent) {
      res.status(500).json({ code: "Service Error - Timeout" });
    }
  }
});

module.exports = router;
