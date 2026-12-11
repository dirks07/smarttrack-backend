import dns from 'dns';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createClient } from '@supabase/supabase-js';

// Prevent IPv6 DNS resolution delays when connecting to Supabase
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
// IN-MEMORY FAST CACHE (30-Second TTL)
// ==========================================
const apiCache = new Map();
const CACHE_TTL_MS = 30 * 1000;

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
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '',
  {
    auth: { persistSession: false, autoRefreshToken: false }
  }
);

// Email dispatch via Brevo REST API
async function sendActivationEmail(recipientEmail, recipientName, token, role) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    throw new Error('BREVO_API_KEY is not configured');
  }

  const backendUrl = 'https://smarttrack-backend-v6l4.onrender.com';
  const activationUrl = `${backendUrl}/api/auth/activate?token=${token}&role=${role}`;
  const senderEmail = process.env.SENDER_EMAIL || 'dirkshaned@gmail.com';

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'api-key': apiKey,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'CDM SmartTrack', email: senderEmail },
      to: [{ email: recipientEmail, name: recipientName }],
      subject: 'Activate Your CDM SmartTrack Account',
      htmlContent: `
        <div style="background:#090d16;color:#ffffff;padding:32px;text-align:center;font-family:sans-serif;border-radius:12px;max-width:500px;margin:auto;">
          <h2 style="color:#10b981;letter-spacing:1px;margin-bottom:12px;">CDM SMARTTRACK</h2>
          <p style="color:#94a3b8;font-size:14px;margin-bottom:24px;">Smart Equipment & Asset Management</p>
          <p style="color:#e2e8f0;font-size:16px;">Hello <strong>${recipientName}</strong>,</p>
          <p style="color:#94a3b8;font-size:14px;line-height:1.5;">Thank you for registering. Please confirm your email address to activate your account and start using the system.</p>
          <a href="${activationUrl}" style="background:#10b981;color:#022c22;padding:12px 28px;text-decoration:none;font-weight:bold;font-size:15px;display:inline-block;border-radius:8px;margin:24px 0;">Activate Account</a>
          <p style="color:#64748b;font-size:12px;">If you did not request this registration, you can safely ignore this email.</p>
        </div>
      `
    })
  });

  if (!res.ok) {
    const responseText = await res.text();
    let message = responseText;
    try {
      const errorData = JSON.parse(responseText);
      message = errorData.message || errorData.code || responseText;
    } catch {}
    throw new Error(`Brevo email dispatch failed (${res.status}): ${message || 'Unknown error'}`);
  }
}

app.get('/', (req, res) => {
  res.send('SmartTrack API is live and operational.');
});

// ==========================================
// AUTHENTICATION & ACTIVATION
// ==========================================

// Register Admin or Borrower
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

      try {
        await sendActivationEmail(cleanEmail, resolvedName, token, 'admin');
      } catch (mailError) {
        console.error('Admin activation email dispatch failed:', mailError);
        return res.status(502).json({
          error: 'Registration was created, but the activation email could not be sent. Please contact the administrator.'
        });
      }

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your email.'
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

      try {
        await sendActivationEmail(cleanEmail, resolvedName, token, 'borrower');
      } catch (mailError) {
        console.error('Borrower activation email dispatch failed:', mailError);
        return res.status(502).json({
          error: 'Registration was created, but the activation email could not be sent. Please contact the administrator.'
        });
      }

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your email.'
      });
    }
  } catch (err) {
    console.error('Registration handler error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

// Email Activation Link Handler
app.get('/api/auth/activate', async (req, res) => {
  try {
    const { token, role } = req.query;
    if (!token) return res.status(400).send('Invalid or missing activation token.');

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'smarttrack-secret-key');
    const table = role === 'admin' ? 'profiles' : 'borrowers';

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

// Login (Parallel lookup across profiles and borrowers)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, identifier, staff_id, staffId, password } = req.body;
    const loginIdent = (email || identifier || staff_id || staffId || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();

    if (!loginIdent || !cleanPassword) {
      return res.status(400).json({ error: 'Email/ID and password are required' });
    }

    // Query both tables in parallel for 2x faster sign-in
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
            error: 'Account not verified. Please check your email to activate your account.'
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
            error: 'Account not verified. Please check your email to activate your account.'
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
// CATALOG & RESTOCK (items table + RAM Cache)
// ==========================================
app.get('/api/catalog', async (req, res) => {
  try {
    const cached = getCached('catalog_all');
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached);
    }

    const { data, error } = await supabase
      .from('items')
      .select('id,sku,name,category,unit,total_quantity,available_quantity')
      .order('name');
    if (error) throw error;

    const payload = data || [];
    setCached('catalog_all', payload);
    res.setHeader('X-Cache', 'MISS');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/catalog', async (req, res) => {
  try {
    const { sku, name, category, quantity } = req.body;
    const qty = parseInt(quantity, 10) || 1;
    const cleanSku = (sku || '').trim();

    const { data: existing, error: lookupError } = await supabase
      .from('items')
      .select('id,name,category,total_quantity,available_quantity')
      .eq('sku', cleanSku)
      .maybeSingle();

    if (lookupError) throw lookupError;

    if (existing) {
      const { data, error } = await supabase
        .from('items')
        .update({
          name: (name || existing.name || '').trim(),
          category: category || existing.category || 'Equipment',
          total_quantity: Number(existing.total_quantity || 0) + qty,
          available_quantity: Number(existing.available_quantity || 0) + qty,
          updated_at: new Date().toISOString()
        })
        .eq('id', existing.id)
        .select('id,sku,name,category,total_quantity,available_quantity')
        .single();

      if (error) throw error;
      invalidateCache('catalog');
      return res.json(data);
    } else {
      const { data, error } = await supabase
        .from('items')
        .insert([{
          sku: cleanSku,
          name: (name || '').trim(),
          category: category || 'Equipment',
          total_quantity: qty,
          available_quantity: qty
        }])
        .select('id,sku,name,category,total_quantity,available_quantity')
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

app.put('/api/catalog/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { origSku, sku, name, category, total_quantity, available_quantity } = req.body;
    const cleanSku = (sku || '').trim();
    const cleanName = (name || '').trim();
    const totalQty = Number(total_quantity);
    const availableQty = Number(available_quantity);

    if (!cleanSku || !cleanName) {
      return res.status(400).json({ error: 'SKU and name are required.' });
    }
    if (!Number.isFinite(totalQty) || totalQty < 0 || !Number.isFinite(availableQty) || availableQty < 0) {
      return res.status(400).json({ error: 'Total and available quantities must be non-negative numbers.' });
    }

    let existing = null;
    if (id !== origSku) {
      const { data, error } = await supabase
        .from('items')
        .select('id')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      existing = data;
    }
    if (!existing) {
      const lookupSku = (origSku || id).trim();
      const { data, error } = await supabase
        .from('items')
        .select('id')
        .eq('sku', lookupSku)
        .maybeSingle();
      if (error) throw error;
      existing = data;
    }
    if (!existing) return res.status(404).json({ error: 'Catalog item not found.' });

    const { data, error } = await supabase
      .from('items')
      .update({
        sku: cleanSku,
        name: cleanName,
        category: category || 'Equipment',
        total_quantity: totalQty,
        available_quantity: availableQty,
        updated_at: new Date().toISOString()
      })
      .eq('id', existing.id)
      .select('id,sku,name,category,unit,total_quantity,available_quantity')
      .single();
    if (error) throw error;

    invalidateCache('catalog');
    return res.json(data);
  } catch (err) {
    console.error('Catalog update API error:', err);
    return res.status(500).json({ error: err.message || 'Catalog update failed.' });
  }
});

// ==========================================
// REQUISITION ROUTES (RAM Cache + Auto-Invalidate)
// ==========================================
app.post('/api/requisitions', async (req, res) => {
  try {
    const bId = req.body.borrower_id || req.body.borrowerId || null;
    const bName = req.body.borrower_name || req.body.borrowerName || 'Borrower';
    const iId = req.body.item_id || req.body.itemId || null;
    const iName = req.body.item_name || req.body.itemName || req.body.equipmentName || 'Equipment Item';
    const qty = parseInt(req.body.quantity, 10) || 1;

    const { data, error } = await supabase
      .from('requisitions')
      .insert([{
        borrower_id: bId,
        borrower_name: bName,
        item_id: iId,
        item_name: iName,
        quantity: qty,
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
    const { status } = req.body;

    const updatePayload = { status: status.toLowerCase() };
    if (status.toLowerCase() === 'approved' || status.toLowerCase() === 'claimed') {
      updatePayload.dispatched_at = new Date().toISOString();
    } else if (status.toLowerCase() === 'returned') {
      updatePayload.returned_at = new Date().toISOString();
    }

    const { data, error } = await supabase
      .from('requisitions')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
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

  // Keep-alive self-ping every 10 minutes in production to prevent Render 15-min cold starts
  const renderUrl = process.env.RENDER_EXTERNAL_URL || 'https://smarttrack-backend-v6l4.onrender.com';
  if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
    setInterval(() => {
      fetch(`${renderUrl}/health`).catch(() => {});
    }, 10 * 60 * 1000);
  }
});
