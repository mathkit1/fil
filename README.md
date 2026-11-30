# fil

Messagerie web sombre et sobre. Chaque personne reçoit un code unique (ex. `K7F2-9QXM`) à l'inscription ; on s'ajoute mutuellement avec ce code. Notifications push sur téléphone quand on n'est pas sur le site.

## Tester sur ton PC

    npm install
    npm start

Puis ouvre http://localhost:3000 (les notifications push demandent HTTPS, sauf sur localhost).

## Mettre en ligne gratuitement (sans Mac)

Il te faut un compte GitHub, un compte Render et un compte Turso, tous gratuits.

### 1. La base de données (Turso)
Sur Render, le disque est effacé à chaque redémarrage : la base doit donc être hébergée à part.
1. Crée un compte sur https://turso.tech et une base nommée `fil`.
2. Récupère son URL (`libsql://fil-xxx.turso.io`) et crée un token d'accès.

### 2. Le code (GitHub)
1. Crée un dépôt GitHub vide nommé `fil`.
2. Dépose-y tous les fichiers de ce dossier (bouton « Add file » > « Upload files », sans `node_modules`).

### 3. Le site (Render)
1. Sur https://render.com : New > Web Service > choisis ton dépôt `fil`.
2. Build command : `npm install`   Start command : `npm start`   Plan : Free.
3. Dans « Environment », ajoute :
   - `TURSO_DATABASE_URL` : l'URL libsql de ta base
   - `TURSO_AUTH_TOKEN` : le token Turso
   - `VAPID_SUBJECT` : `mailto:ton@email.com`
4. Déploie. Render te donne une adresse en `https://fil-xxxx.onrender.com`.

Les clés des notifications (VAPID) sont créées automatiquement au premier démarrage et enregistrées dans la base.

Note : le plan gratuit de Render met le site en veille après ~15 min sans visite ; la première ouverture prend alors environ une minute. Les notifications continuent d'arriver, car l'envoi d'un message réveille le serveur.

## Notifications sur téléphone

- **Android** : ouvre le site dans Chrome, crée un compte, puis Profil > « Activer les notifications ». Tu peux aussi « Installer l'application » depuis le menu de Chrome.
- **iPhone** (iOS 16.4 minimum) : ouvre le site dans Safari, touche Partager > « Sur l'écran d'accueil », puis ouvre fil depuis la nouvelle icône et active les notifications dans le Profil. Sans cette étape, iOS n'autorise pas les notifications web.

## Bon à savoir

- Pas de mot de passe : le compte est lié à l'appareil (jeton dans le navigateur). Se déconnecter ou vider les données du navigateur fait perdre le compte.
- Ajouter quelqu'un avec son code est réciproque et immédiat (pas de demande à accepter).
- Messages stockés en clair dans la base (pas de chiffrement de bout en bout).
