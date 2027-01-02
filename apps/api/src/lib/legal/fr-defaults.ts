// ─── Legal document defaults (French) ───────────────────────────────────────
// 0.7.02 — EIGHT French documents transcribed from the uploaded comprehensive
// legal pack (Pack Juridique Complet — Partie II : Version Française): the
// Anonymous Guest (Zero-PII) set (1.1–1.4) and the Full-mode set (2.1–2.4).
// Keyed by docType; merged by ./index.ts (titleFr/contentFr). {{...}}
// placeholders are resolved at serve time from the server-stored operator
// identity (Admin → Legal & Agreements).

export interface LegalDocDefaultFr {
  title: string
  content: string
}

export const legalDefaultsFr: Record<string, LegalDocDefaultFr> = {
  // ── 1.2 Conditions d'Utilisation Client — Mode Invité Anonyme (Zero-PII) ──
  AGREEMENT_CUSTOMER: {
    title: "Conditions d'Utilisation Client — Mode Invité Anonyme (Zero-PII)",
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1 (Mode Invité) : La réservation de tickets est gratuite en mode invité anonyme sans création de compte. Le ticket est conservé localement sur votre appareil. La capacité juridique (ou accord parental pour les mineurs) est requise.

Art. 2 (Intermédiaire Technique) : Blasti fournit uniquement un logiciel de gestion de files d'attente. Le contrat de prestation est conclu directement avec l'Agence, seule responsable de la qualité, des tarifs et des obligations de la Loi n° 09-03.

Art. 3 (Tickets, Attente et Arrêt Automatique à la Fermeture) : Les temps d'attente sont estimatifs et peuvent s'appuyer sur des statistiques de service anonymisées. L'Agence peut annuler le tour en cas d'absence, exiger une confirmation de présence par scan QR, et configurer l'arrêt automatique des nouvelles réservations avant l'heure de fermeture (heure d'Alger). Sur l'application Android, l'alerte plein écran d'appel du tour (USE_FULL_SCREEN_INTENT) est réservée exclusivement à l'édition Direct APK (absente de l'édition Google Play) et peut être désactivée ou ajustée à tout moment dans les paramètres Android.

Art. 4 (Conduite Interdite) : Sont strictement interdits : les réservations abusives ou automatisées (bots), la revente de tickets, la saisie de données personnelles ou médicales, et toute atteinte à la sécurité ou ingénierie inverse. Blasti peut bloquer techniquement et immédiatement les abus.

Art. 5 (Preuve et Responsabilité) : Les acceptations électroniques ont force probante (Lois 18-05 et 15-04). Propriété intellectuelle réservée à Blasti. Responsabilité limitée au dommage direct prouvé, sans préjudice de la Loi 09-03.

Art. 6 (Droit et Juridiction) : Les présentes sont régies par le droit algérien ; les tribunaux algériens sont compétents.`,
  },

  // ── 1.3 Contrat Propriétaire d'Agence — Mode Invité Anonyme (Zero-PII) ──
  AGREEMENT_AGENCY_OWNER: {
    title: "Contrat Propriétaire d'Agence — Mode Invité Anonyme (Zero-PII)",
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1–2 (Éligibilité et Règles Zero-PII) : L'Agence garantit son immatriculation légale en Algérie (RC, agrément, carte d'artisan ou d'auto-entrepreneur, NIF/NIS) et transmet ses pièces fiscales localement en Algérie pour facturation. Le profil public se limite au nom commercial, horaires et tarifs DZD ; il est interdit de saisir des noms personnels, téléphones ou données médicales de clients. Les comptes du personnel sont strictement fonctionnels.

Art. 3 (E-Commerce, Protection du Consommateur et Fermeture) : Respect des Lois 18-05 (exclusion des Art. 3 et 5) et 09-03 ; exactitude des informations publiées, y compris l'activation optionnelle de l'arrêt automatique des tickets avant la fermeture et la marge de grâce (heure d'Alger).

Art. 4 (Abonnements et Facturation) : Abonnements en DZD via CIB/EDAHABIA (Chargily) ou virement local (renouvellement manuel sans prélèvement automatique), ou via stores mobiles selon leurs règles. Facturation locale conforme aux Décrets exécutifs 05-468 et 19-89 ; chaque partie supporte ses propres impôts.

Art. 5 (Équipements, Réseau Local HMAC et Écrans) : L'Agence sécurise ses équipements locaux (poste de bureau, borne kiosque, écrans TV, imprimante), leur appairage par jetons signés et l'élection d'autorité locale protégée par HMAC-SHA256 sur le réseau privé (LAN), et n'affiche que les numéros de tickets sur les écrans d'attente.

Art. 6 (Responsabilité et Résiliation) : L'Agence indemnise Blasti de tout manquement légal imputable. Plafond annuel de responsabilité de Blasti fixé aux frais payés sur 12 mois (hors faute lourde). Délai de 30 jours pour exporter les statistiques en fin de contrat. Droit et tribunaux algériens.`,
  },

  // ── 1.4 Accord Utilisateur Personnel (Staff) — Mode Invité Anonyme (Zero-PII) ──
  AGREEMENT_STAFF: {
    title: 'Accord Utilisateur Personnel (Staff) — Mode Invité Anonyme (Zero-PII)',
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1–2 (Compte Fonctionnel et Relation de Travail) : Compte créé par le Propriétaire d'Agence avec identifiant fonctionnel et mot de passe uniquement, sans données personnelles ni OTP. Ne constitue pas un contrat de travail (régi exclusivement par la Loi n° 90-11) ; Blasti n'en est pas partie.

Art. 3 (Interdictions, Confidentialité) : Interdiction de saisir des données personnelles/médicales de clients, de falsifier les tickets ou d'utiliser le compte après fin de fonction. Confidentialité stricte survivant à la désactivation.

Art. 4 (Désactivation et Juridiction) : Désactivation possible à tout moment. Responsabilité selon le Code civil algérien ; tribunaux algériens compétents (hors litiges du travail).`,
  },

  // ── 1.1 Politique de Confidentialité — Mode Invité Anonyme (Zero-PII) ──
  PRIVACY_POLICY: {
    title: 'Politique de Confidentialité — Mode Invité Anonyme (Zero-PII)',
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} ({{OPERATOR_LEGAL_STATUS}}) — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}} — DPO : {{DPO_NAME}} ({{DPO_EMAIL}})

1. Champ d'application et Privacy by Design : La présente politique régit le fonctionnement de Blasti (blastidz.online) en mode Invité Anonyme (Zero-PII), conçu selon le principe de minimisation de la Loi n° 18-07 modifiée par la Loi n° 25-11, la Loi n° 18-05 et le Décret présidentiel n° 20-05. Aucune donnée personnelle de client ou d'employé n'est collectée ou stockée sur les serveurs d'exploitation.

2. Données non collectées (Engagement Zero-PII) : Noms, prénoms, numéros de téléphone, emails, photos, comptes clients, codes OTP, données de santé sensibles (Art. 18), journaux d'adresses IP persistants, traceurs publicitaires et identités personnelles des employés ne sont ni collectés ni stockés sur les serveurs d'exploitation.

3. Données techniques et commerciales limitées : Seules sont traitées : (a) les numéros de tickets anonymes stockés localement sur l'appareil du client ; (b) les informations commerciales publiques des agences (nom commercial, horaires, règles d'arrêt automatique avant fermeture, services, identifiant technique et mot de passe haché) ; (c) les comptes fonctionnels générés pour le personnel (ex. guichet_1) ; (d) la diffusion temps réel anonyme (WebSocket) du numéro appelé ; (e) une protection anti-spam éphémère en mémoire vive (RAM) sans stockage d'IP et des journaux techniques de diagnostic/performance soumis à purge automatique ; (f) la synchronisation locale HMAC-SHA256 entre équipements d'une même agence sur le réseau LAN privé ; (g) les données de facturation fiscale des agences (Décret exécutif 05-468), conservées et traitées exclusivement en local en Algérie hors serveur d'exploitation.

4. Architecture Bi-Nœuds et Hébergement (Zero-DB sur le nœud de compilation) : L'infrastructure repose sur un nœud national principal hébergeant la base de données PostgreSQL et l'API d'exploitation en Algérie (chez {{HOSTING_PROVIDER_NAME}}, {{HOSTING_COUNTRY}}), et un nœud technique secondaire dédié exclusivement à la compilation statique, à l'archivage des paquets d'installation et à la signature cryptographique des binaires Android (clefs protégées par AES-256-GCM), sans aucune base de données client ni donnée personnelle (Zero-DB / Zero-PII), évitant tout transfert transfrontalier de données personnelles (Art. 44). Le passage au Mode Complet est subordonné aux formalités préalables auprès de l'ANPDP.

5. Notifications Android (Google Play vs Direct APK) : L'application Android Google Play n'intègre pas la permission USE_FULL_SCREEN_INTENT (supprimée du manifeste via tools:node="remove"), ni les permissions d'installation tierce ni les identifiants publicitaires. L'édition Direct APK peut utiliser l'affichage plein écran d'alerte de tour (CallStyle / USE_FULL_SCREEN_INTENT sous Android 14+/15/16) uniquement avec l'autorisation explicite de l'utilisateur et sans collecter le contenu d'autres applications.

6. Conservation, Sécurité et Droits : Les tickets invités sont purgés chaque nuit ; les journaux techniques sont purgés selon la rétention configurée ; les factures locales sont conservées 10 ans en Algérie. Sécurité assurée par TLS, HMAC-SHA256 et hachage (Art. 38). Les droits d'accès, rectification, effacement et opposition (Art. 32–36) relatifs au dossier local de facturation s'exercent via {{DPO_EMAIL}} (réponse sous 30 jours), avec droit de réclamation auprès de l'ANPDP et notification de violation sous 5 jours (Loi 25-11).`,
  },

  // ── 2.2 Conditions d'Utilisation Client — Mode Complet (Full Mode) ──
  AGREEMENT_CUSTOMER_FULL: {
    title: "Conditions d'Utilisation Client — Mode Complet (Full Mode)",
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1–3 (Compte, Intermédiaire et Tickets) : Capacité juridique (accord parental pour mineurs), un compte par personne, protection des identifiants/OTP. Blasti est un intermédiaire technique ; l'Agence assume seule les obligations de la Loi 09-03. Temps d'attente estimatifs ; arrêt automatique possible avant fermeture selon les horaires de l'Agence ; restrictions possibles en cas de no-shows répétés. Interdiction absolue d'inscrire des données médicales ou de tiers dans les avis ou messages.

Art. 4–5 (Notifications et Éditions Android) : L'alerte de tour plein écran (USE_FULL_SCREEN_INTENT) est incluse exclusivement dans l'édition Direct APK (retirée de l'édition Google Play pour conformité Android 14+/15/16) et peut être désactivée ou ajustée dans les paramètres de l'application et du système.

Art. 6–8 (Paiements, Preuve, Conduite et Suppression de Compte) : Paiements éventuels en DZD via Chargily (CIB/EDAHABIA) ; droits de rétractation et remboursement (Lois 18-05 et 09-03) exercés auprès du fournisseur concerné. Preuve électronique (Loi 15-04). Interdiction des faux comptes, bots et revente. Responsabilité limitée au dommage direct prouvé. Suppression définitive du compte disponible à tout moment via /legal/delete-account (avec vérification OTP et annulation immédiate des alertes de tour programmées) ; droit et tribunaux algériens.`,
  },

  // ── 2.3 Contrat Propriétaire d'Agence avec Annexe Sous-Traitance — Mode Complet ──
  AGREEMENT_AGENCY_OWNER_FULL: {
    title: "Contrat Propriétaire d'Agence avec Annexe Sous-Traitance — Mode Complet (Full Mode)",
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1–5 (Éligibilité, Personnel, E-Commerce, Abonnements et Équipements) : L'Agence garantit sa légalité en Algérie, gère ses comptes Staff, respecte les Lois 18-05 (hors activités prohibées Art. 3 et 5) et 09-03, configure fidèlement ses horaires et son arrêt automatique avant fermeture, et sécurise ses équipements locaux (authentification d'appairage et signatures HMAC-SHA256 sur le réseau LAN privé). Abonnements DZD via Chargily (renouvellement manuel CIB/EDAHABIA) ou stores mobiles ; facturation conforme aux Décrets 05-468 et 19-89.

Art. 6 (Protection des Données et Sous-Traitance — Art. 38) : L'Agence est Responsable indépendant du traitement de ses clients (déclarations ANPDP, DPO si requis, affichage minimal TV). En qualité de Sous-traitant (Art. 38), Blasti s'engage à traiter les données uniquement sur instruction documentée de l'Agence, maintenir l'isolation bi-nœuds (base de données sur le nœud national uniquement ; nœud de compilation/signature Zero-DB et clefs AES-256-GCM), appliquer la sécurité de l'Art. 38 et du Décret 20-05, assister l'Agence pour les droits des clients et notifier sans délai toute violation pour permettre le signalement ANPDP sous 5 jours.

Art. 7–8 (Responsabilité et Export) : Indemnisation mutuelle en cas de manquement ; plafond annuel de responsabilité de Blasti limité aux frais des 12 derniers mois (hors faute lourde). Exportation des données sous 30 jours après résiliation. Droit et tribunaux algériens.`,
  },

  // ── 2.4 Accord Utilisateur Personnel (Staff) — Mode Complet (Full Mode) ──
  AGREEMENT_STAFF_FULL: {
    title: 'Accord Utilisateur Personnel (Staff) — Mode Complet (Full Mode)',
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Opérateur : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}}

Art. 1–2 (Compte et Contrat de Travail) : Compte strictement personnel géré par le Propriétaire d'Agence ; ne jamais partager identifiants ou OTP. Ne constitue pas un contrat de travail (Loi n° 90-11).

Art. 3–5 (Interdictions, Confidentialité et Juridiction) : Interdiction d'accès non autorisé, falsification, capture d'écran/export de données clients ou saisie de données de santé non autorisées. Confidentialité stricte survivant à la désactivation et transmission immédiate des demandes de droits au Propriétaire d'Agence. Désactivation à tout moment ; Code civil et tribunaux algériens (hors litiges du travail).`,
  },

  // ── 2.1 Politique de Confidentialité — Mode Complet (Full Mode) ──
  PRIVACY_POLICY_FULL: {
    title: 'Politique de Confidentialité — Mode Complet (Full Mode)',
    content: `Version : {{DOCUMENT_VERSION}} (Plateforme 0.8.42) | Mise à jour : {{LAST_UPDATED_DATE}} | Référence ANPDP : {{ANPDP_REF_NUMBER}} | Opérateur : {{OPERATOR_LEGAL_NAME}} ({{OPERATOR_LEGAL_STATUS}}) — Carte/RC : {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — RIB : {{OPERATOR_RIB}} — NIF : {{OPERATOR_NIF}} — Adresse : {{OPERATOR_ADDRESS}} — Email : {{OPERATOR_EMAIL}} — Tél : {{OPERATOR_PHONE}} — DPO : {{DPO_NAME}} ({{DPO_EMAIL}})

1. Cadre légal et rôles : Conforme à la Loi n° 18-07 modifiée par la Loi n° 25-11, aux Lois 18-05, 09-03, 15-04 et au Décret présidentiel 20-05. Blasti agit comme Responsable de traitement pour la plateforme et la facturation, et comme Sous-traitant (Art. 38) pour les traitements effectués par l'Agence sur ses clients.

2. Données collectées et finalités : Données d'identité et compte (nom, téléphone, email, mot de passe haché, wilaya/commune), codes OTP, jetons de notification push FCM, historique des tickets et no-shows, messages de support/chat agence-client et pièces jointes, avis (hors données médicales interdites), références de paiement via Chargily (CIB/EDAHABIA, sans stockage de carte), logs de sécurité/IP/diagnostic soumis à purge, et données d'agences et du personnel. Bases légales (Art. 7) : exécution du contrat, obligations légales, intérêt légitime sécuritaire et consentement exprès enregistré (document, version, date, IP). Marketing uniquement sur consentement séparé (Art. 37).

3. Architecture Bi-Nœuds, Signature et Réseau Local : Le nœud national principal héberge l'API et la base PostgreSQL ; le nœud technique secondaire (Zero-DB / Zero-PII) effectue exclusivement la compilation statique, l'archivage des versions et la signature Android via des clés protégées par chiffrement AES-256-GCM. Les communications inter-appareils sur le réseau local (LAN) d'une agence utilisent des balises signées par HMAC-SHA256.

4. Notifications Android (Google Play vs Direct APK) : Les notifications de tour utilisent Firebase Cloud Messaging (FCM) et, sous Android 14+/15/16, les notifications natives d'appel (CallStyle) avec respect du mode Ne Pas Déranger uniquement sur autorisation. La permission USE_FULL_SCREEN_INTENT est strictement réservée à l'édition Direct APK et retirée de l'édition Google Play.

5. Partage et Transferts Internationaux (Art. 44 et 45) : Aucune vente de données. Partage limité à l'Agence, Chargily, aux prestataires de communication ({{COMMUNICATION_PROVIDERS}}, dont FCM pour la délivrance push), à l'hébergeur ({{HOSTING_PROVIDER_NAME}} en {{HOSTING_COUNTRY}}) et aux autorités légales. Conformément à l'Art. 44, aucun transfert vers un pays étranger n'a lieu sans autorisation préalable de l'ANPDP et niveau de protection suffisant (ou exception légale expresse de l'Art. 45), sous la référence {{ANPDP_REF_NUMBER}}.

6. Conservation, Sécurité, Suppression de Compte (/legal/delete-account) et Droits : Comptes pendant leur durée active ; logs OTP, diagnostic et sécurité soumis à purge automatique (jusqu'à 12 mois) ; historique de files jusqu'à 24 mois ; factures et preuves de consentement jusqu'à 10 ans. Sécurité conforme à l'Art. 38 (TLS, HMAC-SHA256, AES-256-GCM, registre des traitements et des violations, notification ANPDP sous 5 jours selon la Loi 25-11). L'utilisateur peut initier la suppression de son compte à tout moment via /legal/delete-account : après vérification OTP, le compte est effacé/anonymisé, la session locale est purgée et toutes les alertes de tour programmées sont immédiatement annulées. Les droits d'accès, rectification, effacement et opposition s'exercent aussi via {{DPO_EMAIL}} (réponse sous 30 jours) avec réclamation possible auprès de l'ANPDP. Protection des mineurs et cookies strictement techniques.`,
  },
}
