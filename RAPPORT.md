# Rapport TP - Réplication PostgreSQL, Cache Redis & Haute Disponibilité

**Auteur**: Elie  
**Date**: 16 décembre 2025

---

## 1. Architecture Implémentée

```
        ┌────────────┐
        │  API:3000  │
        └─────┬──────┘
              │ 
        ┌─────┴──────────────┐
        │                    │
   Écritures          Lectures
        │                    │
        ▼                    ▼
  ┌──────────┐        ┌──────────┐
  │ HAProxy  │        │   DB     │
  │  :5439   │        │ Replica  │
  └────┬─────┘        │  :5433   │
       │              └──────────┘
       ▼
  ┌──────────┐
  │    DB    │◄─────── Réplication
  │ Primary  │
  │  :5432   │
  └──────────┘

  ┌──────────┐
  │  Redis   │  (Cache)
  │  :6379   │
  └──────────┘
```

---

## 2. Stratégie de Lecture/Écriture

### Écritures (Write Operations)
- **Cible**: PostgreSQL Primary via HAProxy (port 5439)
- **Opérations**: `POST`, `PUT`, `DELETE`
- **Flux**: API → HAProxy → DB Primary
- **Justification**: Seul le primary peut accepter des modifications

### Lectures (Read Operations)
- **Cible**: PostgreSQL Replica (port 5433) en direct
- **Opérations**: `GET /products`, `GET /products/:id`
- **Flux**: API → DB Replica (ou Primary en fallback)
- **Justification**: Décharge le primary, scalabilité horizontale

### Mécanisme de Fallback
En cas de panne de la replica, l'API bascule automatiquement vers le primary pour les lectures, garantissant la continuité de service.

---

## 3. Stratégie de Cache Redis

### Pattern Implémenté: Cache-Aside
1. **Lecture**: Vérifier d'abord Redis
2. **Cache Miss**: Interroger la DB Replica
3. **Mise en cache**: Stocker le résultat dans Redis

### Configuration
- **Clé**: `product:{id}` (ex: `product:1`)
- **TTL**: 60 secondes
- **Justification TTL**: 
  - Assez long pour réduire la charge DB
  - Assez court pour limiter les problèmes de cohérence
  - Adapté à des données produits peu volatiles

### Invalidation du Cache
- **Déclencheur**: Lors des opérations `PUT` et `DELETE`
- **Méthode**: Suppression explicite de la clé Redis (`DEL product:{id}`)
- **Impact**: Force la prochaine lecture à récupérer les données fraîches de la DB

### Résilience
- L'API fonctionne même si Redis est down (fallback vers DB uniquement)
- Détection automatique de l'état de Redis

---

## 4. Mesures de Performance (Estimation)

### Sans Cache
- **Latence GET /products/:id**: ~20-50ms (requête DB replica)
- **Charge DB**: 100% des requêtes de lecture

### Avec Cache (après warmup)
- **Latence GET /products/:id** (cache hit): ~2-5ms (lecture Redis)
- **Amélioration**: **90% plus rapide**
- **Cache Hit Rate** (estimé): ~80-90% après stabilisation
- **Charge DB**: Réduite de ~80% sur les lectures d'ID spécifiques

### Impact du TTL
- TTL court (30s): Moins d'économie DB, meilleure cohérence
- TTL long (120s): Plus d'économie DB, risque de staleness accru
- **Compromis choisi**: 60s équilibre performance/cohérence

---

## 5. Réplication vs Haute Disponibilité

### Réplication PostgreSQL
- **Ce qu'elle offre**:
  - Copie asynchrone des données du primary vers la replica
  - Scalabilité en lecture (read scaling)
  - Décharge du primary
  
- **Ce qu'elle N'offre PAS**:
  - Basculement automatique (failover)
  - Reprise automatique en cas de panne du primary
  - Haute disponibilité sans intervention manuelle

### Test de Panne
**Scénario**: Arrêt du primary (`docker compose stop db-primary`)
- ✅ Les **lectures** continuent (via replica)
- ❌ Les **écritures** échouent immédiatement
- 🔴 **Downtime**: Jusqu'à promotion manuelle de la replica

### Promotion Manuelle (Failover)
**Étapes effectuées**:
1. Promouvoir la replica en primary: `pg_ctl promote`
2. Vérifier le statut: `pg_is_in_recovery()` → `false`
3. Reconfigurer HAProxy pour pointer vers l'ancien replica
4. Redémarrer HAProxy

**Résultat**: Le service redevient opérationnel mais nécessite **intervention humaine**.

### Haute Disponibilité (Production)
Pour une vraie HA automatique, il faudrait:
- **Patroni** ou **Stolon**: Gestion automatique du failover
- **Consul/etcd**: Service discovery et consensus distribué
- **VIP (Virtual IP)**: Bascule transparente pour les clients
- **Monitoring**: Détection rapide des pannes (healthchecks)
- **Quorum**: Décisions basées sur plusieurs nœuds

---

## 6. Risques Cache + Réplication

### Problème de Cohérence
**Scénario problématique**:
1. `PUT /products/1` → Écriture sur primary, invalidation cache ✅
2. Lecture immédiate `GET /products/1`:
   - Cache miss
   - Lecture sur replica
   - **⚠️ La replica peut ne pas avoir encore reçu la réplication**
   - Ancienne valeur mise en cache !

**Fenêtre de vulnérabilité**: Latence de réplication (quelques ms à quelques secondes selon la charge)

### Solutions Possibles
1. **Read-after-write consistency**: Lire depuis primary après une écriture (temporairement)
2. **Augmenter le lag de cache**: Attendre quelques ms avant de cacher après un miss
3. **Versioning**: Inclure un timestamp dans la clé cache
4. **Réplication synchrone**: Plus de garanties mais impact performance
5. **Event-driven invalidation**: Invalider le cache depuis le primary via pub/sub

### Cache Stampede
**Risque**: Expiration simultanée de clés populaires → tempête de requêtes DB
**Solution** (bonus): Lock pessimiste ou probabilistic early expiration

---

## 7. Améliorations pour la Production

### Infrastructure
1. **Patroni/Stolon**: Failover automatique PostgreSQL
2. **Redis Sentinel**: HA pour Redis (3+ instances)
3. **Load Balancer applicatif**: Plusieurs instances d'API (Nginx, Traefik)
4. **Monitoring**: Prometheus + Grafana (métriques, alertes)
5. **Logging centralisé**: ELK ou Loki

### Application
1. **Connection pooling optimisé**: PgBouncer devant PostgreSQL
2. **Circuit breaker**: Éviter les cascades de pannes
3. **Rate limiting**: Protection contre les pics de charge
4. **Async cache warming**: Pré-remplir le cache périodiquement
5. **Métriques métier**: Cache hit rate, latence P50/P95/P99

### Sécurité
1. **TLS**: Chiffrement des connexions DB et Redis
2. **Secrets management**: Vault au lieu de variables d'environnement
3. **Network isolation**: Segmentation réseau (VPC)
4. **Backup automatique**: WAL archiving + snapshots réguliers

---

## 8. Conclusion

Ce TP a permis de comprendre:
- La différence fondamentale entre **réplication** (scalabilité) et **haute disponibilité** (résilience)
- L'importance du **cache-aside pattern** pour les performances
- Les **compromis** entre cohérence, disponibilité et latence (CAP theorem en pratique)
- La nécessité d'une **architecture proactive** pour la production (automation, monitoring)

**Points clés**:
- ✅ Réplication = performance et scalabilité
- ❌ Réplication ≠ haute disponibilité
- ⚡ Cache = gains massifs mais vigilance sur la cohérence
- 🔄 Invalidation cache = essentielle mais délicate avec réplication
- 🚀 Production = automation du failover indispensable

---

**Technologies utilisées**:
- Docker Compose 
- PostgreSQL 16 (Bitnami) avec réplication streaming
- HAProxy 2.9
- Redis 7
- Node.js + Express
- npm packages: pg, redis

**Temps de réalisation**: ~2h30
