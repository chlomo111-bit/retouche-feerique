# Retouche féerique

Site privé (protégé par mot de passe) : tu envoies une photo de grossesse, tu choisis l'univers, la robe et la lumière, et Seedream 5.5 (via fal.ai) renvoie la version féerique. Une image par retouche par défaut, environ 0,065 $ l'image.

- `server.js` : petit serveur sans dépendance (Node 18+). Il garde la clé fal.ai secrète, limite les images par jour (`MAX_IMAGES_PER_DAY`) et bloque les mauvais mots de passe.
- `public/index.html` : l'interface (téléphone d'abord).
- Sans `FAL_KEY`, le site tourne en **mode démo** : la photo revient sans retouche et rien n'est dépensé.

## Installer sur le serveur (VPS)

1. Créer un compte sur fal.ai, ajouter un peu de crédit, créer une clé API.
2. Sur le serveur :
   ```
   git clone https://github.com/chlomo111-bit/retouche-feerique /opt/bots/retouche-feerique
   cd /opt/bots/retouche-feerique && cp .env.example .env && nano .env   # FAL_KEY + APP_PASSWORD
   ```
3. Service permanent (`/etc/systemd/system/retouche-feerique.service`) :
   ```
   [Unit]
   Description=Retouche feerique
   After=network.target
   [Service]
   WorkingDirectory=/opt/bots/retouche-feerique
   EnvironmentFile=/opt/bots/retouche-feerique/.env
   ExecStart=/usr/bin/node server.js
   Restart=always
   [Install]
   WantedBy=multi-user.target
   ```
   puis `systemctl enable --now retouche-feerique`.
4. Adresse HTTPS avec Caddy (`/etc/caddy/Caddyfile`) :
   ```
   retouche.assoulineweb.com {
     reverse_proxy 127.0.0.1:3100
   }
   ```
   puis `systemctl reload caddy`, et un enregistrement DNS `retouche` vers l'IP du serveur.

## Limites connues

- Le visage est protégé uniquement par la consigne donnée à l'IA : toujours le vérifier avant d'envoyer à la cliente.
- Les commandes en cours sont gardées en mémoire : si le serveur redémarre pendant une retouche, il faut la relancer.

## Se connecter avec Higgsfield

Sur l'écran d'accueil, le bouton « Se connecter avec Higgsfield » ouvre la page de connexion Higgsfield (OAuth). Une fois connecté, chaque retouche utilise **tes crédits Higgsfield** (≈ 1,5 crédit par image, Seedream 5.5) au lieu de la clé fal.ai. Il faut un abonnement Higgsfield payant. La clé fal.ai reste possible avec le mot de passe. Le choix du compte se fait dans la section 4 de l'appli.

Test sans dépenser : `node test/mock-higgsfield.js` puis `HF_BASE=http://127.0.0.1:3188 APP_PASSWORD=test node server.js`.
Les sessions sont stockées dans `data/` (ignoré par git).

## Séances, lieux, historique

- Séances : grossesse, couple, famille, portrait. Lieux : féerique, urbain, monuments (Tour Eiffel, Colisée, Big Ben, Taj Mahal, Santorin, Jérusalem, Tel Aviv, Brooklyn), nature. Option « Garder ma tenue d'origine ».
- Chaque retouche terminée est enregistrée dans `data/history/` (à sauvegarder si besoin). Touche une carte pour l'ouvrir en plein écran, la télécharger ou la supprimer.

## Accès et galerie (version 3)

- Le mot de passe est **obligatoire** pour tout le site ; ensuite « Se connecter avec Higgsfield » est dans la section « Compte et consignes ». Sans mot de passe, personne ne voit l'historique.
- Plafond de dépense Higgsfield : `HF_MAX_CREDITS_DAY` (défaut 45 crédits/jour).
- Onglet Galerie : « Mes retouches » (recherche, favoris, nom de la cliente, Refaire, comparaison Avant/Après) et « Higgsfield » (tes images déjà générées dans ton compte, avec bouton Retoucher).
- Plusieurs photos d'un coup (jusqu'à 12) avec les mêmes réglages.

## Save the date

Séance « Save the date » (ou case à cocher section 5) : noms du couple, date (calendrier ou texte libre), lieu, langue de la date, écriture (Élégant/Romantique/Moderne), couleur, position. Le texte est dessiné par le site (pas par l'IA) sur chaque résultat ; « Sans texte » donne la version brute. Le bouton « Save the date » du plein écran l'ajoute aussi à une ancienne retouche.

## Retouche beauté

Section 5 : lisser la peau (boutons, bleus), améliorer le visage, les cheveux, la tenue, avec intensité léger/naturel/marqué. « Beauté seule » ne touche ni le décor ni la tenue. Le visage garde son identité ; vérifie toujours avec le curseur Avant/Après.

## Nouveautés (décembre 2026)
- Moteur « Visage fidèle » (Nano Banana Pro) en plus de « Rapide » (Seedream)
- « Verrouiller le visage » : recolle le vrai visage sur le résultat (MediaPipe, dans le navigateur)
- Bouton 4K (agrandissement Higgsfield), filigrane au téléchargement
- Lien privé par cliente (`/s/<jeton>`, aperçu filigrané), désactivable
- Presets enregistrés, sauvegarde automatique quotidienne (`data/backup`, 5 dernières), bouton « Télécharger la sauvegarde »
- Retouche classique (onglet) : étalonnage doré + glow dans le navigateur, sans IA ni crédit, visages protégés
- Sets avec aperçu de la robe ; bouton « Aperçu du set » pour utiliser une vraie photo comme vignette
