import dns from 'dns';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import { createClient } from '@supabase/supabase-js';

dns.setDefaultResultOrder('ipv4first');
dotenv.config();

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization']
}));

app.use(express.json({ limit: '5mb' }));

// ==========================================
// IN-MEMORY FAST CACHE (15-Second TTL)
// ==========================================
const apiCache = new Map();
const CACHE_TTL_MS = 15 * 1000;

function getCached(key) {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    apiCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  apiCache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function invalidateCache(prefix) {
  for (const key of apiCache.keys()) {
    if (key.startsWith(prefix)) apiCache.delete(key);
  }
}

// ==========================================
// HEALTH CHECK & SUPABASE CLIENT
// ==========================================
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: Math.round(process.uptime()), timestamp: Date.now() });
});

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || '',
  {
    auth: { persistSession: false, autoRefreshToken: false }
  }
);

// ==========================================
// GMAIL SMTP ACTIVATION EMAIL DISPATCH
// ==========================================
const gmailUser = process.env.GMAIL_USER || process.env.SMTP_USER || 'dirkshaned@gmail.com';
const gmailPass = process.env.GMAIL_APP_PASS || process.env.GMAIL_PASS || process.env.SMTP_PASS || '';

const mailTransporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: {
    user: gmailUser,
    pass: gmailPass
  }
});

async function sendActivationEmail(recipientEmail, recipientName, token, role) {
  if (!gmailUser || !gmailPass) {
    throw new Error('GMAIL_USER or GMAIL_APP_PASS is missing in server environment.');
  }

  const backendUrl = (process.env.RENDER_BASE_URL || process.env.APP_URL || 'https://smarttrack-backend-v614.onrender.com').replace(/\/$/, '');
  const activationUrl = `${backendUrl}/api/auth/activate?token=${encodeURIComponent(token)}&role=${encodeURIComponent(role)}`;

  await mailTransporter.sendMail({
    from: `"CDM SmartTrack" <${gmailUser}>`,
    to: recipientEmail,
    subject: 'Activate Your CDM SmartTrack Account',
    html: `
      <div style="background:#090d16;color:#ffffff;padding:32px;text-align:center;font-family:sans-serif;border-radius:12px;max-width:500px;margin:auto;">
        <h2 style="color:#10b981;letter-spacing:1px;margin-bottom:12px;">CDM SMARTTRACK</h2>
        <p style="color:#94a3b8;font-size:14px;margin-bottom:24px;">Smart Equipment &amp; Asset Management</p>
        <p style="color:#e2e8f0;font-size:16px;">Hello <strong>${recipientName}</strong>,</p>
        <p style="color:#94a3b8;font-size:14px;line-height:1.5;">Thank you for registering. Please confirm your email address to activate your account and start using the system.</p>
        <a href="${activationUrl}" style="background:#10b981;color:#022c22;padding:12px 28px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;border-radius:8px;margin:24px 0;">Activate Account</a>
        <p style="color:#64748b;font-size:12px;word-break:break-all;">Or copy this link: ${activationUrl}</p>
      </div>
    `
  });
}

app.get('/', (req, res) => {
  res.send('SmartTrack API is live and operational.');
});

// ==========================================
// AUTHENTICATION & ACTIVATION
// ==========================================
app.post('/api/auth/register', async (req, res) => {
  try {
    const {
      fullName,
      full_name,
      staffId,
      staff_id,
      email,
      password,
      department,
      role = 'borrower'
    } = req.body;

    const resolvedName = (fullName || full_name || '').trim();
    const resolvedStaffId = (staffId || staff_id || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();
    const resolvedDept = department || (role === 'admin' ? 'Property Custodian' : 'Student');

    if (!cleanEmail || !cleanPassword || !resolvedName) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }

    if (role === 'admin') {
      const { data: existing } = await supabase
        .from('profiles')
        .select('id, email, staff_id')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing) {
        return res.status(400).json({ error: 'An admin with this email or Staff ID already exists.' });
      }

      const { data, error } = await supabase
        .from('profiles')
        .insert([{
          full_name: resolvedName,
          staff_id: resolvedStaffId || null,
          email: cleanEmail,
          password_hash: cleanPassword,
          department: resolvedDept,
          role: 'admin',
          is_verified: false
        }])
        .select('id')
        .single();

      if (error) throw error;

      const token = jwt.sign(
        { id: data.id, role: 'admin' },
        process.env.JWT_SECRET || 'smarttrack-secret-key',
        { expiresIn: '1d' }
      );

      await sendActivationEmail(cleanEmail, resolvedName, token, 'admin');

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your Gmail.'
      });
    } else {
      const { data: existing } = await supabase
        .from('borrowers')
        .select('id, email, staff_id')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing) {
        return res.status(400).json({ error: 'A borrower with this email or ID is already registered.' });
      }

      const insertPayload = {
        full_name: resolvedName,
        email: cleanEmail,
        password: cleanPassword,
        department: resolvedDept,
        is_verified: false
      };
      if (resolvedStaffId) insertPayload.staff_id = resolvedStaffId;

      const { data, error } = await supabase
        .from('borrowers')
        .insert([insertPayload])
        .select('id')
        .single();

      if (error) throw error;

      const token = jwt.sign(
        { id: data.id, role: 'borrower' },
        process.env.JWT_SECRET || 'smarttrack-secret-key',
        { expiresIn: '1d' }
      );

      await sendActivationEmail(cleanEmail, resolvedName, token, 'borrower');

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your Gmail.'
      });
    }
  } catch (err) {
    console.error('Registration handler error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

app.get('/api/auth/activate', async (req, res) => {
  try {
    const { token, role } = req.query;
    if (!token) return res.status(400).send('Invalid or missing activation token.');

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'smarttrack-secret-key');
    const targetRole = role || decoded.role;
    const table = targetRole === 'admin' ? 'profiles' : 'borrowers';

    const { error } = await supabase
      .from(table)
      .update({ is_verified: true })
      .eq('id', decoded.id);

    if (error) throw error;

    res.send(`
      <div style="background:#090d16;color:#ffffff;padding:40px;text-align:center;font-family:sans-serif;height:100vh;">
        <h1 style="color:#10b981;">Account Activated!</h1>
        <p style="color:#cbd5e1;font-size:16px;">Your account has been successfully verified. You can now return to the app or admin workstation and sign in.</p>
      </div>
    `);
  } catch (err) {
    res.status(400).send(`
      <div style="background:#090d16;color:#ffffff;padding:40px;text-align:center;font-family:sans-serif;height:100vh;">
        <h1 style="color:#ef4444;">Activation Failed</h1>
        <p style="color:#cbd5e1;">The activation link is invalid or has expired.</p>
      </div>
    `);
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, identifier, staff_id, staffId, password } = req.body;
    const loginIdent = (email || identifier || staff_id || staffId || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();

    if (!loginIdent || !cleanPassword) {
      return res.status(400).json({ error: 'Email/ID and password are required' });
    }

    const [adminResult, borrowerResult] = await Promise.all([
      supabase
        .from('profiles')
        .select('id, full_name, staff_id, email, password_hash, department, role, is_verified')
        .or(`email.ilike.${loginIdent},staff_id.ilike.${loginIdent}`)
        .maybeSingle(),
      supabase
        .from('borrowers')
        .select('id, full_name, staff_id, email, password, department, is_verified')
        .or(`email.ilike.${loginIdent},staff_id.ilike.${loginIdent}`)
        .maybeSingle()
    ]);

    const adminUser = adminResult.data;
    if (adminUser) {
      const storedHash = adminUser.password_hash || '';
      let isValid = cleanPassword === storedHash;
      if (!isValid && storedHash.startsWith('$2')) {
        isValid = await bcrypt.compare(cleanPassword, storedHash);
      }

      if (isValid) {
        if (!adminUser.is_verified) {
          return res.status(403).json({
            error: 'Account not verified. Please check your Gmail to activate your account.'
          });
        }

        const safeAdmin = { ...adminUser };
        delete safeAdmin.password_hash;

        const token = jwt.sign(
          { id: adminUser.id, role: adminUser.role || 'admin', email: adminUser.email },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '7d' }
        );
        return res.json({
          message: 'Admin login successful',
          token,
          user: safeAdmin,
          profile: safeAdmin
        });
      }
    }

    const borrowerUser = borrowerResult.data;
    if (borrowerUser) {
      const storedPass = borrowerUser.password || '';
      let isValid = cleanPassword === storedPass;
      if (!isValid && storedPass.startsWith('$2')) {
        isValid = await bcrypt.compare(cleanPassword, storedPass);
      }

      if (isValid) {
        if (!borrowerUser.is_verified) {
          return res.status(403).json({
            error: 'Account not verified. Please check your Gmail to activate your account.'
          });
        }

        const safeBorrower = { ...borrowerUser };
        delete safeBorrower.password;

        const token = jwt.sign(
          { id: borrowerUser.id, role: 'borrower', email: borrowerUser.email },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '7d' }
        );
        return res.json({
          message: 'Borrower login successful',
          token,
          user: safeBorrower,
          profile: safeBorrower
        });
      }
    }

    return res.status(401).json({ error: 'Invalid credentials. Please verify your email/ID and password.' });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

// ==========================================
// CATALOG CRUD (GET, POST, PUT, PATCH, DELETE)
// ==========================================
app.get('/api/catalog', async (req, res) => {
  try {
    invalidateCache('catalog');
    res.setHeader('Cache-Control', 'no-store');
    const { data, error } = await supabase
      .from('items')
      .select('*')
      .order('name');
    if (error) throw error;

    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/catalog', async (req, res) => {
  try {
    const { mode, id, origSku, sku, name, category, location, destination, records_only, quantity, total_quantity, available_quantity } = req.body;
    if (mode === 'edit') {
      return handleUpdateCatalogItem({
        params: { id: String(id || origSku || sku || '') },
        body: req.body
      }, res);
    }

    const qty = parseInt(quantity ?? total_quantity, 10) || 1;
    const cleanSku = (sku || '').trim();

    const { data: existing, error: lookupError } = await supabase
      .from('items')
      .select('*')
      .eq('sku', cleanSku)
      .maybeSingle();

    if (lookupError) throw lookupError;

    if (existing) {
      const updateFields = {
        name: (name || existing.name || '').trim(),
        category: category || existing.category || 'Equipment',
        total_quantity: Number(existing.total_quantity || 0) + qty,
        available_quantity: Number(existing.available_quantity || 0) + qty,
        updated_at: new Date().toISOString()
      };
      if (location !== undefined) updateFields.location = location;
      if (destination !== undefined) updateFields.destination = destination;
      if (records_only !== undefined) updateFields.records_only = records_only;

      const { data, error } = await supabase
        .from('items')
        .update(updateFields)
        .eq('id', existing.id)
        .select('*')
        .single();

      if (error) throw error;
      invalidateCache('catalog');
      return res.json(data);
    } else {
      const insertFields = {
        sku: cleanSku,
        name: (name || '').trim(),
        category: category || 'Equipment',
        total_quantity: qty,
        available_quantity: available_quantity !== undefined ? parseInt(available_quantity, 10) : qty
      };
      if (location !== undefined) insertFields.location = location;
      if (destination !== undefined) insertFields.destination = destination;
      if (records_only !== undefined) insertFields.records_only = records_only;

      const { data, error } = await supabase
        .from('items')
        .insert([insertFields])
        .select('*')
        .single();

      if (error) throw error;
      invalidateCache('catalog');
      return res.status(201).json(data);
    }
  } catch (err) {
    console.error('Restock API error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Edit Item Details (Supports both PUT and PATCH)
async function handleUpdateCatalogItem(req, res) {
  try {
    const { id } = req.params;
    const { origSku, sku, name, category, location, total_quantity, available_quantity } = req.body || {};
    const updatePayload = {};
    if (sku !== undefined) updatePayload.sku = sku;
    if (name !== undefined) updatePayload.name = name;
    if (category !== undefined) updatePayload.category = category;
    if (location !== undefined) updatePayload.location = location;
    for (const [field, value] of Object.entries({ total_quantity, available_quantity })) {
      if (value === undefined) continue;
      const quantity = Number(value);
      if (!Number.isInteger(quantity) || quantity < 0) {
        return res.status(400).json({ error: `${field} must be a non-negative integer.` });
      }
      updatePayload[field] = quantity;
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({ error: 'At least one catalog field must be provided.' });
    }

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let existing = null;
    if (uuidPattern.test(id)) {
      const { data, error } = await supabase
        .from('items')
        .select('id')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      existing = data;
    }

    if (!existing) {
      const skuCandidates = [...new Set([id, origSku].filter(Boolean).map(value => String(value).trim()))];
      for (const skuCandidate of skuCandidates) {
        const { data, error } = await supabase
          .from('items')
          .select('id')
          .eq('sku', skuCandidate)
          .maybeSingle();
        if (error) throw error;
        if (data) {
          existing = data;
          break;
        }
      }
    }

    if (!existing) {
      return res.status(400).json({ error: `Catalog item "${id}" was not found.` });
    }

    const { data, error } = await supabase
      .from('items')
      .update(updatePayload)
      .eq('id', existing.id)
      .select('*');

    if (error) throw error;
    if (!data || !data[0]) {
      return res.status(400).json({ error: `Catalog item "${id}" was not updated.` });
    }
    invalidateCache('catalog');
    return res.status(200).json({ success: true, item: data[0] });
  } catch (err) {
    console.error('Update catalog item error:', err);
    return res.status(500).json({ error: err.message });
  }
}

app.put('/api/catalog/:id', handleUpdateCatalogItem);
app.patch('/api/catalog/:id', handleUpdateCatalogItem);

app.delete('/api/catalog/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from('items').delete().eq('id', id);
    if (error) throw error;
    invalidateCache('catalog');
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Explicit cache flush endpoint if frontend writes directly to Supabase
app.post('/api/catalog/invalidate', (req, res) => {
  invalidateCache('catalog');
  res.json({ cleared: true });
});

// ==========================================
// REQUISITIONS & REAL-TIME STOCK SYNC
// ==========================================
app.post('/api/requisitions', async (req, res) => {
  try {
    const bId = req.body.borrower_id || req.body.borrowerId || null;
    const bName = req.body.borrower_name || req.body.borrowerName || 'Borrower';
    const iId = req.body.item_id || req.body.itemId || null;
    const iName = req.body.item_name || req.body.itemName || req.body.equipmentName || 'Equipment Item';
    const qty = parseInt(req.body.quantity, 10) || 1;
    const purpose = req.body.purpose || '';

    const { data, error } = await supabase
      .from('requisitions')
      .insert([{
        borrower_id: bId,
        borrower_name: bName,
        item_id: iId,
        item_name: iName,
        quantity: qty,
        purpose,
        status: 'pending',
        requested_at: new Date().toISOString()
      }])
      .select()
      .single();

    if (error) throw error;
    invalidateCache('requisitions');
    res.status(201).json(data);
  } catch (err) {
    console.error('Requisition error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/requisitions', async (req, res) => {
  try {
    const cached = getCached('requisitions_all');
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached);
    }

    const { data, error } = await supabase
      .from('requisitions')
      .select('*')
      .order('requested_at', { ascending: false })
      .limit(300);
    if (error) throw error;

    const payload = data || [];
    setCached('requisitions_all', payload);
    res.setHeader('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/requisitions/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const nextStatus = (req.body.status || '').toLowerCase();

    const { data: existingReq, error: fetchErr } = await supabase
      .from('requisitions')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr) throw fetchErr;

    const prevStatus = (existingReq.status || '').toLowerCase();
    const updatePayload = { status: nextStatus };

    if (nextStatus === 'approved' || nextStatus === 'claimed') {
      updatePayload.dispatched_at = new Date().toISOString();
    } else if (nextStatus === 'returned') {
      updatePayload.returned_at = new Date().toISOString();
    }

    const { data, error } = await supabase
      .from('requisitions')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    // Keep items.available_quantity synchronized with requisition lifecycle
    if (existingReq.item_id) {
      const { data: itemRow } = await supabase
        .from('items')
        .select('id, total_quantity, available_quantity')
        .eq('id', existingReq.item_id)
        .maybeSingle();

      if (itemRow) {
        const qty = Number(existingReq.quantity || 1);
        let newAvail = Number(itemRow.available_quantity || 0);

        if ((nextStatus === 'approved' || nextStatus === 'claimed') && prevStatus === 'pending') {
          newAvail = Math.max(0, newAvail - qty);
        } else if ((nextStatus === 'returned' || nextStatus === 'rejected') && (prevStatus === 'approved' || prevStatus === 'claimed')) {
          newAvail = Math.min(Number(itemRow.total_quantity || newAvail + qty), newAvail + qty);
        }

        await supabase
          .from('items')
          .update({ available_quantity: newAvail, updated_at: new Date().toISOString() })
          .eq('id', itemRow.id);
      }
    }

    invalidateCache('requisitions');
    invalidateCache('catalog');
    return res.json(data || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`SmartTrack Server active on port ${PORT}`);

  const renderUrl = process.env.RENDER_BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://smarttrack-backend-v614.onrender.com';
  if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
    setInterval(() => {
      fetch(`${renderUrl}/health`).catch(() => {});
    }, 10 * 60 * 1000);
  }
});
