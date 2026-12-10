import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.use(express.static(__dirname, {
  extensions: ['html']
}));

app.get('/api/config', (_req, res) => {
  const adminUsers = process.env.ADMIN_USERS || process.env.ADMIN_EMAIL || 'machaddoo@gmail.com';
  const presetUsers = process.env.PRESET_USERS || '';
  res.json({
    adminUsers: adminUsers.split(',').map(s => s.trim()).filter(Boolean),
    presetUsers: presetUsers ? presetUsers.split(',').map(s => s.trim()).filter(Boolean) : []
  });
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Painel de Escala running at http://${HOST}:${PORT}`);
});
