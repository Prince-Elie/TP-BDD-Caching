const express = require('express');
const { Pool } = require('pg');
const redis = require('redis');

const app = express();
app.use(express.json());

// Configuration PostgreSQL Primary (pour les écritures via HAProxy)
const primaryPool = new Pool({
  host: process.env.DB_PRIMARY_HOST || 'haproxy',
  port: process.env.DB_PRIMARY_PORT || 5432,
  user: process.env.DB_USER || 'app',
  password: process.env.DB_PASSWORD || 'app_pwd',
  database: process.env.DB_NAME || 'appdb',
});

// Configuration PostgreSQL Replica (pour les lectures)
const replicaPool = new Pool({
  host: process.env.DB_REPLICA_HOST || 'db-replica',
  port: process.env.DB_REPLICA_PORT || 5432,
  user: process.env.DB_USER || 'app',
  password: process.env.DB_PASSWORD || 'app_pwd',
  database: process.env.DB_NAME || 'appdb',
});

// Configuration Redis
let redisClient;
let redisAvailable = true;

(async () => {
  try {
    redisClient = redis.createClient({
      socket: {
        host: process.env.REDIS_HOST || 'redis',
        port: process.env.REDIS_PORT || 6379,
      }
    });

    redisClient.on('error', (err) => {
      console.error('Redis Client Error:', err);
      redisAvailable = false;
    });

    redisClient.on('connect', () => {
      console.log('✅ Connected to Redis');
      redisAvailable = true;
    });

    await redisClient.connect();
  } catch (err) {
    console.error('Failed to connect to Redis:', err);
    redisAvailable = false;
  }
})();

// Initialisation de la base de données
const initDB = async () => {
  try {
    await primaryPool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        price_cents INT NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log('✅ Table products created/verified');
  } catch (err) {
    console.error('Error creating table:', err);
  }
};

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    redis: redisAvailable ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString()
  });
});

// GET /products - Liste tous les produits (lecture depuis replica)
app.get('/products', async (req, res) => {
  try {
    // Tentative de lecture depuis replica, fallback vers primary si erreur
    let result;
    try {
      result = await replicaPool.query('SELECT * FROM products ORDER BY id');
      console.log('📖 Read from REPLICA');
    } catch (err) {
      console.warn('⚠️ Replica unavailable, fallback to PRIMARY');
      result = await primaryPool.query('SELECT * FROM products ORDER BY id');
      console.log('📖 Read from PRIMARY (fallback)');
    }
    
    res.json({
      count: result.rows.length,
      products: result.rows
    });
  } catch (err) {
    console.error('Error fetching products:', err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

// GET /products/:id - Récupère un produit (avec cache Redis)
app.get('/products/:id', async (req, res) => {
  const { id } = req.params;
  const cacheKey = `product:${id}`;
  
  try {
    // 1. Essayer de lire depuis le cache Redis
    if (redisAvailable) {
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          console.log(`🎯 CACHE HIT for product:${id}`);
          return res.json({
            source: 'cache',
            product: JSON.parse(cached)
          });
        }
        console.log(`❌ CACHE MISS for product:${id}`);
      } catch (err) {
        console.error('Redis error:', err);
        redisAvailable = false;
      }
    }

    // 2. Si pas dans le cache, lire depuis la replica
    let result;
    try {
      result = await replicaPool.query('SELECT * FROM products WHERE id = $1', [id]);
      console.log('📖 Read from REPLICA');
    } catch (err) {
      console.warn('⚠️ Replica unavailable, fallback to PRIMARY');
      result = await primaryPool.query('SELECT * FROM products WHERE id = $1', [id]);
      console.log('📖 Read from PRIMARY (fallback)');
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const product = result.rows[0];

    // 3. Mettre en cache (TTL: 60 secondes)
    if (redisAvailable) {
      try {
        await redisClient.setEx(cacheKey, 60, JSON.stringify(product));
        console.log(`💾 Cached product:${id} with TTL 60s`);
      } catch (err) {
        console.error('Redis cache error:', err);
      }
    }

    res.json({
      source: 'database',
      product: product
    });
  } catch (err) {
    console.error('Error fetching product:', err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

// POST /products - Crée un nouveau produit (écriture sur primary)
app.post('/products', async (req, res) => {
  const { name, price_cents } = req.body;

  if (!name || !price_cents) {
    return res.status(400).json({ error: 'name and price_cents are required' });
  }

  try {
    const result = await primaryPool.query(
      'INSERT INTO products (name, price_cents) VALUES ($1, $2) RETURNING *',
      [name, price_cents]
    );
    console.log('✏️ Write to PRIMARY');
    
    res.status(201).json({
      message: 'Product created',
      product: result.rows[0]
    });
  } catch (err) {
    console.error('Error creating product:', err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

// PUT /products/:id - Met à jour un produit (écriture sur primary + invalidation cache)
app.put('/products/:id', async (req, res) => {
  const { id } = req.params;
  const { name, price_cents } = req.body;

  if (!name && !price_cents) {
    return res.status(400).json({ error: 'At least one field (name or price_cents) is required' });
  }

  try {
    // Construire la requête UPDATE dynamiquement
    const updates = [];
    const values = [];
    let paramCount = 1;

    if (name) {
      updates.push(`name = $${paramCount++}`);
      values.push(name);
    }
    if (price_cents) {
      updates.push(`price_cents = $${paramCount++}`);
      values.push(price_cents);
    }
    
    updates.push(`updated_at = NOW()`);
    values.push(id);

    const query = `UPDATE products SET ${updates.join(', ')} WHERE id = $${paramCount} RETURNING *`;
    
    const result = await primaryPool.query(query, values);
    console.log('✏️ Update on PRIMARY');

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Invalidation du cache Redis
    if (redisAvailable) {
      try {
        const cacheKey = `product:${id}`;
        await redisClient.del(cacheKey);
        console.log(`🗑️ Cache invalidated for product:${id}`);
      } catch (err) {
        console.error('Redis invalidation error:', err);
      }
    }

    res.json({
      message: 'Product updated',
      product: result.rows[0]
    });
  } catch (err) {
    console.error('Error updating product:', err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

// DELETE /products/:id - Supprime un produit (écriture sur primary + invalidation cache)
app.delete('/products/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const result = await primaryPool.query('DELETE FROM products WHERE id = $1 RETURNING *', [id]);
    console.log('✏️ Delete on PRIMARY');

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Invalidation du cache Redis
    if (redisAvailable) {
      try {
        const cacheKey = `product:${id}`;
        await redisClient.del(cacheKey);
        console.log(`🗑️ Cache invalidated for product:${id}`);
      } catch (err) {
        console.error('Redis invalidation error:', err);
      }
    }

    res.json({
      message: 'Product deleted',
      product: result.rows[0]
    });
  } catch (err) {
    console.error('Error deleting product:', err);
    res.status(500).json({ error: 'Database error', details: err.message });
  }
});

// Démarrage du serveur
const PORT = process.env.PORT || 3000;

const startServer = async () => {
  // Attendre un peu que la DB soit prête
  await new Promise(resolve => setTimeout(resolve, 5000));
  
  await initDB();
  
  app.listen(PORT, () => {
    console.log(`🚀 API listening on port ${PORT}`);
    console.log(`📊 Primary DB: ${process.env.DB_PRIMARY_HOST}:${process.env.DB_PRIMARY_PORT}`);
    console.log(`📖 Replica DB: ${process.env.DB_REPLICA_HOST}:${process.env.DB_REPLICA_PORT}`);
    console.log(`🔴 Redis: ${process.env.REDIS_HOST}:${process.env.REDIS_PORT}`);
  });
};

startServer();

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, closing connections...');
  await primaryPool.end();
  await replicaPool.end();
  if (redisClient) await redisClient.quit();
  process.exit(0);
});
