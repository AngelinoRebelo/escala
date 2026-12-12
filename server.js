import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import sessionHandler from './api/auth/session.js';
import checkRegistrationHandler from './api/auth/check-registration.js';
import adminUsersHandler from './api/admin/users.js';
import dataHandler from './api/data.js';
import importarEscalaHandler from './api/ia/importar-escala.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));

app.all('/api/auth/session', (req, res) => sessionHandler(req, res));
app.all('/api/auth/check-registration', (req, res) => checkRegistrationHandler(req, res));
app.all('/api/admin/users', (req, res) => adminUsersHandler(req, res));
app.all('/api/data', (req, res) => dataHandler(req, res));
app.all('/api/ia/importar-escala', (req, res) => importarEscalaHandler(req, res));

app.use('/public', express.static(path.join(__dirname, 'public')));
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets')));

app.get(['/', '/index.html'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/') || /\.[a-z0-9]+$/i.test(req.path)) {
    return res.status(404).end();
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Painel de Escala running at http://${HOST}:${PORT}`);
});
