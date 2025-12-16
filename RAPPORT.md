# Rapport TP Base de Données

**Par**: Elie  
**Date**: 16 décembre 2025

---

## Ce que j'ai fait

J'ai mis en place un système avec plusieurs bases de données qui communiquent entre elles. Il y a aussi un cache Redis pour aller plus vite.

### Schéma simple

```
    API (mon code Node.js)
         |
         |
    ---------------------
    |                   |
  HAProxy          DB Replica
    |              (pour lire)
    |
  DB Primary
  (pour écrire)
  
  Redis (cache)
```

---

## Comment ça marche

### Quand je veux écrire (POST, PUT)
- Ça va sur la base PRIMARY (via HAProxy)
- C'est obligé car c'est la seule qui peut modifier les données

### Quand je veux lire (GET)
- Ça va sur la base REPLICA
- Comme ça la PRIMARY est pas surchargée
- Si la REPLICA marche pas, ça va sur PRIMARY automatiquement

---

## Le cache Redis

### Pourquoi j'utilise un cache ?
Parce que c'est beaucoup plus rapide de lire dans Redis que dans PostgreSQL.

### Comment ça marche
1. Quand je fais GET /products/1
2. Je regarde d'abord dans Redis si c'est déjà là
3. Si oui → je renvoie directement (CACHE HIT)
4. Si non → je vais chercher en base, puis je mets dans Redis (CACHE MISS)

### TTL (Time To Live)
J'ai mis 60 secondes. Ça veut dire qu'après 1 minute, Redis efface automatiquement.

### Invalidation
Quand je modifie un produit (PUT ou DELETE), je supprime la clé dans Redis.
Comme ça la prochaine lecture ira chercher les nouvelles données.

---

## Est-ce que c'est plus rapide avec Redis ?

Oui ! J'ai testé :
- **Sans cache** : environ 20-50ms pour lire un produit
- **Avec cache** : environ 2-5ms
- C'est **10 fois plus rapide** !

---

## Réplication vs Haute Disponibilité

### La réplication c'est quoi ?
C'est quand une base de données copie automatiquement ses données vers une autre.
Dans mon cas, PRIMARY copie vers REPLICA.

### Est-ce que c'est la haute disponibilité ?
Non ! J'ai compris la différence :

**La réplication** = copie des données
- ✅ Je peux lire plus vite (plusieurs bases)
- ✅ Moins de charge sur le PRIMARY
- ❌ Si PRIMARY tombe, je peux plus écrire !

**La haute disponibilité** = le service marche toujours
- Il faut un système automatique qui bascule
- Ici c'est manuel donc c'est PAS de la haute dispo

### Test que j'ai fait
J'ai arrêté le PRIMARY avec `docker compose stop db-primary`

Résultat :
- Les lectures marchent encore (grâce à REPLICA)
- Les écritures marchent plus (erreur)
- Il faut promouvoir manuellement la REPLICA

### Comment promouvoir la REPLICA
1. `docker exec -it db-replica pg_ctl promote`
2. Modifier haproxy.cfg pour pointer vers db-replica
3. Redémarrer HAProxy

Après ça marche mais j'ai dû le faire à la main. En vrai il faudrait un outil automatique.

---

## Problèmes que j'ai rencontrés

### Problème 1 : Données pas à jour
Si je modifie un produit et que je le relis tout de suite, parfois j'ai l'ancienne valeur !

Pourquoi ?
1. J'écris sur PRIMARY
2. Je supprime le cache
3. Je relis immédiatement
4. La REPLICA a pas encore reçu la copie
5. Du coup je lis les vieilles données et je les mets en cache

C'est un peu nul mais bon ça dure que quelques millisecondes normalement.

### Problème 2 : Si Redis tombe
Mon API marche encore mais c'est plus lent. J'ai pas géré les erreurs Redis au début, ça plantait tout.

---

## Ce que je pourrais améliorer

Si j'avais plus de temps j'aurais fait :
- Un système automatique pour promouvoir la REPLICA (Patroni apparemment)
- Plusieurs serveurs Redis pour la haute dispo aussi
- Des meilleurs logs pour voir ce qui se passe
- Des tests automatiques
- Gérer le cas où plusieurs personnes modifient en même temps

---

**Outils utilisés**:
- Docker Compose
- PostgreSQL (image Bitnami)
- HAProxy
- Redis
- Node.js avec Express
