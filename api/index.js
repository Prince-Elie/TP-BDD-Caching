// Importation des bibliothèques nécessaires
const express = require('express');
const { Pool } = require('pg');
const redis = require('redis');

// Création de l'application Express
const app = express();
app.use(express.json());

// Connexion à la base de données PRIMARY (pour écrire)
const primaryDB = new Pool({
  host: 'haproxy',
  port: 5432,
  user: 'app',
  password: 'app_pwd',
  database: 'appdb',
});

// Connexion à la base de données REPLICA (pour lire)
const replicaDB = new Pool({
  host: 'db-replica',
  port: 5432,
  user: 'app',
  password: 'app_pwd',
  database: 'appdb',
});

// Connexion à Redis pour le cache
let cache;

// Fonction pour se connecter à Redis
async function connectRedis() {
  try {
    cache = redis.createClient({
      socket: {
        host: 'redis',
        port: 6379
      }
    });
    await cache.connect();
    console.log('Redis connecté');
  } catch (err) {
    console.log('Erreur Redis:', err);
  }
}

connectRedis();

// Créer la table products si elle n'existe pas
async function createTable() {
  try {
    await primaryDB.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        price_cents INT NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log('Table products créée');
  } catch (err) {
    console.log('Erreur création table:', err);
  }
}

// Route de test
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// GET tous les produits
app.get('/products', async (req, res) => {
  try {
    // On lit depuis la replica
    const result = await replicaDB.query('SELECT * FROM products');
    console.log('Lecture depuis REPLICA');
    
    res.json({
      products: result.rows
    });
  } catch (err) {
    console.log('Erreur:', err);
    res.status(500).json({ error: 'Erreur base de données' });
  }
});

// GET un produit par ID (avec cache)
app.get('/products/:id', async (req, res) => {
  const id = req.params.id;
  
  try {
    // 1. Regarder dans le cache Redis
    const cacheKey = 'product:' + id;
    let cachedProduct = await cache.get(cacheKey);
    
    if (cachedProduct) {
      // Si trouvé dans le cache
      console.log('CACHE HIT');
      return res.json({
        source: 'cache',
        product: JSON.parse(cachedProduct)
      });
    }
    
    // 2. Pas dans le cache, on va chercher en base
    console.log('CACHE MISS');
    const result = await replicaDB.query('SELECT * FROM products WHERE id = $1', [id]);
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Produit non trouvé' });
    }
    
    const product = result.rows[0];
    
    // 3. On met dans le cache pour la prochaine fois (60 secondes)
    await cache.setEx(cacheKey, 60, JSON.stringify(product));
    console.log('Mis en cache');
    
    res.json({
      source: 'database',
      product: product
    });
  } catch (err) {
    console.log('Erreur:', err);
    res.status(500).json({ error: 'Erreur' });
  }
});

// POST créer un nouveau produit
app.post('/products', async (req, res) => {
  const name = req.body.name;
  const price_cents = req.body.price_cents;

  if (!name || !price_cents) {
    return res.status(400).json({ error: 'Il manque des infos' });
  }

  try {
    // On écrit sur le PRIMARY
    const result = await primaryDB.query(
      'INSERT INTO products (name, price_cents) VALUES ($1, $2) RETURNING *',
      [name, price_cents]
    );
    console.log('Écriture sur PRIMARY');
    
    res.json({
      message: 'Produit créé',
      product: result.rows[0]
    });
  } catch (err) {
    console.log('Erreur:', err);
    res.status(500).json({ error: 'Erreur' });
  }
});

// PUT modifier un produit
app.put('/products/:id', async (req, res) => {
  const id = req.params.id;
  const name = req.body.name;
  const price_cents = req.body.price_cents;

  try {
    // On met à jour sur le PRIMARY
    const result = await primaryDB.query(
      'UPDATE products SET name = $1, price_cents = $2, updated_at = NOW() WHERE id = $3 RETURNING *',
      [name, price_cents, id]
    );
    console.log('Modification sur PRIMARY');

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Produit non trouvé' });
    }

    // Important: on supprime du cache
    const cacheKey = 'product:' + id;
    await cache.del(cacheKey);
    console.log('Cache supprimé');

    res.json({
      message: 'Produit modifié',
      product: result.rows[0]
    });
  } catch (err) {
    console.log('Erreur:', err);
    res.status(500).json({ error: 'Erreur' });
  }
});

// Démarrer le serveur
async function start() {
  // Attendre que les bases soient prêtes
  setTimeout(async () => {
    await createTable();
    
    app.listen(3000, () => {
      console.log('Serveur démarré sur le port 3000');
    });
  }, 5000);
}

start();
