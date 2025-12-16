# API Documentation

## Démarrage

```bash
# Lancer tous les services
docker compose up -d

# Vérifier le statut
docker compose ps

# Voir les logs de l'API
docker compose logs -f api
```

## Endpoints

### Health Check
```bash
GET http://localhost:3000/health
```

### Liste tous les produits
```bash
# Lecture depuis la replica
curl http://localhost:3000/products
```

### Récupérer un produit par ID
```bash
# Avec cache Redis (TTL 60s)
curl http://localhost:3000/products/1
```

### Créer un produit
```bash
# Écriture sur primary
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "Keyboard", "price_cents": 4999}'
```

### Mettre à jour un produit
```bash
# Écriture sur primary + invalidation cache
curl -X PUT http://localhost:3000/products/1 \
  -H "Content-Type: application/json" \
  -d '{"name": "Mechanical Keyboard", "price_cents": 5999}'
```

### Supprimer un produit
```bash
# Écriture sur primary + invalidation cache
curl -X DELETE http://localhost:3000/products/1
```

## Tests de Réplication

### Vérifier le rôle des bases

**Primary:**
```bash
docker exec -it db-primary psql -U app -d appdb -c "SELECT pg_is_in_recovery();"
# Résultat attendu: f (false)
```

**Replica:**
```bash
docker exec -it db-replica psql -U app -d appdb -c "SELECT pg_is_in_recovery();"
# Résultat attendu: t (true)
```

### Tester la réplication

**Sur primary:**
```bash
docker exec -it db-primary psql -U app -d appdb
INSERT INTO products(name, price_cents) VALUES ('Mouse', 2999);
```

**Sur replica:**
```bash
docker exec -it db-replica psql -U app -d appdb
SELECT * FROM products;
# La ligne doit apparaître après quelques secondes
```

## Tests de Résilience

### Test 1: Panne Redis
```bash
# Arrêter Redis
docker compose stop redis

# L'API doit continuer à fonctionner (sans cache)
curl http://localhost:3000/products

# Redémarrer Redis
docker compose start redis
```

### Test 2: Panne de la Replica
```bash
# Arrêter la replica
docker compose stop db-replica

# Les lectures doivent basculer vers primary
curl http://localhost:3000/products

# Redémarrer la replica
docker compose start db-replica
```

### Test 3: Panne du Primary (+ Promotion)
```bash
# 1. Arrêter le primary
docker compose stop db-primary

# 2. Les écritures échouent
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "Test", "price_cents": 1000}'

# 3. Promouvoir la replica
docker exec -it db-replica bash -c "pg_ctl promote -D /bitnami/postgresql/data"

# 4. Vérifier le nouveau statut
docker exec -it db-replica psql -U app -d appdb -c "SELECT pg_is_in_recovery();"
# Résultat attendu: f (false)

# 5. Modifier HAProxy pour pointer vers db-replica
# Éditer haproxy/haproxy.cfg et changer:
# server primary db-primary:5432 check
# en:
# server primary db-replica:5432 check

# 6. Redémarrer HAProxy
docker compose restart haproxy

# 7. Tester l'écriture
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name": "After Failover", "price_cents": 9999}'
```

## Tests de Cache

### Vérifier le cache hit/miss

**Premier appel (cache miss):**
```bash
curl http://localhost:3000/products/1
# Réponse: "source": "database"
# Logs API: ❌ CACHE MISS for product:1
```

**Deuxième appel immédiat (cache hit):**
```bash
curl http://localhost:3000/products/1
# Réponse: "source": "cache"
# Logs API: 🎯 CACHE HIT for product:1
```

### Tester l'invalidation

```bash
# 1. Lire un produit (mise en cache)
curl http://localhost:3000/products/1

# 2. Modifier le produit (invalidation cache)
curl -X PUT http://localhost:3000/products/1 \
  -H "Content-Type: application/json" \
  -d '{"price_cents": 6999}'

# 3. Relire immédiatement (cache miss, nouvelle valeur)
curl http://localhost:3000/products/1
# Vérifie que price_cents est à jour
```

## Monitoring

### Voir les logs en temps réel
```bash
# Tous les services
docker compose logs -f

# API uniquement
docker compose logs -f api

# Base de données
docker compose logs -f db-primary db-replica
```

### Inspecter Redis
```bash
# Se connecter à Redis CLI
docker exec -it redis redis-cli

# Lister toutes les clés
KEYS *

# Voir une clé spécifique
GET product:1

# Voir le TTL restant
TTL product:1

# Supprimer une clé manuellement
DEL product:1
```

### Vérifier la réplication PostgreSQL
```bash
# Sur le primary, voir les slots de réplication
docker exec -it db-primary psql -U app -d appdb -c "SELECT * FROM pg_stat_replication;"

# Voir le lag de réplication
docker exec -it db-primary psql -U app -d appdb -c "SELECT client_addr, state, sync_state, replay_lag FROM pg_stat_replication;"
```

## Nettoyage

```bash
# Arrêter tous les services
docker compose down

# Supprimer les volumes (données effacées)
docker compose down -v
```
