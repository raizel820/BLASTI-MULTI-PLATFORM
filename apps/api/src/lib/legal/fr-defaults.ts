// ─── Legal document defaults (French) ───────────────────────────────────────
// Complete French translations of the four master documents in ./defaults-*.ts
// Version 3.0 / 2.0 masters (0.7.00 refresh) — transcribed from the operator's
// approved French legal source. Keyed by docType; merged by ./index.ts
// (titleFr / contentFr). {{...}} placeholders are resolved at serve time from
// the server-stored operator identity (Admin → Legal & Agreements).

export interface LegalDocDefaultFr {
  title: string
  content: string
}

export const legalDefaultsFr: Record<string, LegalDocDefaultFr> = {
  AGREEMENT_CUSTOMER: {
    title: 'Conditions Générales d\'Utilisation Client — Blasti',
    content: `Le présent contrat électronique (« Contrat ») lie le Client (« vous ») à l'Opérateur de Blasti (mentions légales publiées sur blastidz.online). En créant un compte ou en utilisant la Plateforme, vous acceptez ce Contrat et la Politique de confidentialité. Il est régi par le droit algérien (Loi 18-07/25-11, Loi 18-05, Loi 09-03, Loi 15-04 et Code civil).

IDENTIFICATION DE L'OPÉRATEUR (MENTIONS LÉGALES)
L'Opérateur de la Plateforme est : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Registre de commerce (RC) : {{OPERATOR_RC}} — Carte auto-entrepreneur : {{OPERATOR_AUTO_ENTREPRENEUR}} — Adresse : {{OPERATOR_ADDRESS}} — Contact : {{OPERATOR_EMAIL}}. Ces identifiants sont conservés sur les serveurs de la Plateforme et mis à jour automatiquement dans le présent document à chaque modification.

1. Éligibilité et Compte
Vous devez disposer de la capacité juridique (consentement du tuteur légal pour les mineurs) et fournir des informations exactes. Un seul compte par personne ; vous êtes responsable de vos identifiants.

2. Intermédiaire technique
Blasti fournit uniquement un outil logiciel de gestion de files d'attente. Le contrat de prestation est conclu directement entre vous et l'Agence, seule responsable de la qualité, des tarifs et des obligations de la Loi 09-03.

3. Tickets et Absences
Les temps d'attente sont estimatifs. Les absences répétées injustifiées (no-shows) peuvent entraîner des restrictions de réservation par l'Agence.

4. Paiements et Rétractation
Les prix sont affichés en Dinars Algériens (DZD). Les paiements électroniques s'effectuent via des prestataires agréés (CIB / EDAHABIA via Chargily) sans stockage de carte par Blasti. Les remboursements et le droit de rétractation légal (Lois 18-05 et 09-03) s'exercent auprès du fournisseur concerné.

5. Preuve électronique
Conformément aux Lois 18-05 et 15-04, les acceptations et notifications électroniques ont la même force probante que l'écrit papier.

6. Usage interdit
Sont interdits : fausses identités, réservations automatisées ou de mauvaise foi, revente de tickets, contournement de sécurité, ingénierie inverse et tout acte contraire à la loi ou à l'ordre public.

7. Propriété intellectuelle, Responsabilité et Force majeure
Tous les droits sur la Plateforme appartiennent à Blasti (licence personnelle non commerciale). La responsabilité de Blasti est limitée aux dommages directs prouvés (hors actes des Agences et force majeure), sans préjudice des règles impératives de la Loi 09-03.

8. Résiliation et Juridiction
Suppression de compte possible à tout moment dans l'application ou sur blastidz.online. Droit algérien applicable ; tribunaux algériens compétents à défaut de règlement amiable (sous réserve des règles de compétence consommateur de la Loi 09-03).`,
  },

  AGREEMENT_AGENCY_OWNER: {
    title: 'Conditions Générales — Propriétaire d\'Agence (Professionnels) — Blasti',
    content: `Ce contrat commercial (« Contrat ») lie l'entreprise ou institution enregistrée (« l'Agence ») à l'Opérateur de Blasti (mentions légales sur blastidz.online). Il est régi par le droit algérien (Loi 18-07/25-11, Loi 18-05, Loi 09-03, Loi 15-04, Code civil et Code de commerce).

IDENTIFICATION DE L'OPÉRATEUR (MENTIONS LÉGALES)
L'Opérateur de la Plateforme est : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Registre de commerce (RC) : {{OPERATOR_RC}} — Carte auto-entrepreneur : {{OPERATOR_AUTO_ENTREPRENEUR}} — Adresse : {{OPERATOR_ADDRESS}} — Contact : {{OPERATOR_EMAIL}}. Ces identifiants sont conservés sur les serveurs de la Plateforme et mis à jour automatiquement dans le présent document à chaque modification.

1. Éligibilité
Vous garantissez être légalement constitué en Algérie (RC, agrément ou carte auto-entrepreneur, NIF/NIS le cas échéant) et habilité à engager l'Agence.

2. Services et Comptes Personnel
Vous administrez vos succursales et comptes Staff, veillez à leur acceptation du Contrat Personnel et de la Politique de confidentialité, et demeurez pleinement responsable de leurs actes.

3. Obligations e-commerce (Lois 18-05 et 09-03)
Votre profil public (tarifs en DZD, horaires, services) doit être exact. Pour toute vente en ligne, vous êtes le « e-fournisseur » légal responsable de l'information précontractuelle, de la facturation électronique (Décret exécutif 19-89) et des droits des consommateurs, à l'exclusion de toute activité prohibée (Articles 3 et 5 de la Loi 18-05).

4. Abonnements et Fiscalité
Facturation en DZD via prestataires agréés (CIB / EDAHABIA via Chargily sur le web, ou facturation de boutique d'applications le cas échéant). Renouvellement automatique sauf résiliation préalable. Chaque partie assume ses obligations fiscales.

5. Équipements et Réseau local
Vous êtes responsable de la sécurité physique, des mises à jour, de l'isolation du réseau local et des jetons d'appairage de vos appareils (PC, bornes, TV, imprimantes).

6. Données Clients et ANPDP
L'Agence agit en responsable de traitement indépendant pour ses clients et s'engage à respecter la Loi 18-07/25-11 (déclarations ANPDP, DPO si requis, minimisation sur écrans TV, interdiction de réutilisation commerciale non autorisée).

7. Propriété intellectuelle, Indemnisation et Responsabilité
Licence limitée à la durée de l'abonnement. Vous indemnisez Blasti contre tout recours lié à vos services ou manquements légaux. Sauf faute intentionnelle ou lourde, la responsabilité annuelle cumulée de Blasti est plafonnée aux frais d'abonnement payés au cours des 12 derniers mois, à l'exclusion des dommages indirects.

8. Résiliation et Export
Suspension possible en cas d'impayé après mise en demeure ou de manquement grave. Délai de trente (30) jours après résiliation pour exporter vos données opérationnelles. Droit et tribunaux algériens compétents.`,
  },

  AGREEMENT_STAFF: {
    title: 'Contrat Utilisateur Personnel (Staff) — Blasti',
    content: `Ce contrat (« Contrat ») régit l'utilisation d'un sous-compte Staff sur Blasti par l'employé ou représentant autorisé (« Utilisateur Staff »), conclu avec l'Opérateur de Blasti (blastidz.online). Il est régi par le droit algérien (Loi 18-07/25-11, Loi 18-05, Loi 15-04 et Code civil).

IDENTIFICATION DE L'OPÉRATEUR (MENTIONS LÉGALES)
L'Opérateur de la Plateforme est : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Registre de commerce (RC) : {{OPERATOR_RC}} — Carte auto-entrepreneur : {{OPERATOR_AUTO_ENTREPRENEUR}} — Adresse : {{OPERATOR_ADDRESS}} — Contact : {{OPERATOR_EMAIL}}. Ces identifiants sont conservés sur les serveurs de la Plateforme et mis à jour automatiquement dans le présent document à chaque modification.

1. Compte personnel
Créé et administré par le Propriétaire d'Agence. Strictement personnel : interdiction de partager les identifiants ou codes OTP ; signalement immédiat de toute compromission.

2. Absence de contrat de travail
Ce Contrat porte uniquement sur l'accès logiciel et ne modifie ni ne remplace votre contrat de travail, régi exclusivement par la Loi n° 90-11 du 21 avril 1990. Blasti est tiers à la relation de travail.

3. Conduite interdite
Interdiction d'accéder à des données hors permissions, de falsifier ou supprimer des tickets/dossiers de mauvaise foi, de maltraiter les clients, d'exporter/capturer les données clients hors fonctions, de porter atteinte à la sécurité ou d'utiliser le compte après la fin de vos fonctions.

4. Confidentialité et Données personnelles
Obligation stricte de confidentialité sur les données clients et d'agence, survivant à la désactivation du compte. Respect impératif de la Loi 18-07/25-11 et transmission immédiate des demandes clients au Propriétaire d'Agence.

5. Suspension, Responsabilité et Juridiction
Désactivation possible à tout moment par l'Agence ou Blasti. Responsabilité limitée au Code civil en cas de faute intentionnelle ou lourde. Litiges liés au compte soumis au droit et aux tribunaux algériens (litiges du travail exclus).`,
  },

  PRIVACY_POLICY: {
    title: 'Politique de Confidentialité de Blasti',
    content: `La présente Politique de confidentialité (« Politique ») explique comment l'opérateur de la plateforme Blasti (« Blasti », « nous », « l'Opérateur ») collecte, traite, conserve et protège les données à caractère personnel des utilisateurs du site blastidz.online, des applications mobiles, des applications de bureau et des équipements connectés (ensemble, la « Plateforme ») : Clients, Propriétaires d'agences et Utilisateurs personnels (Staff).

Elle est établie conformément à la législation de la République Algérienne Démocratique et Populaire, notamment la Loi n° 18-07 du 10 juin 2018 relative à la protection des personnes physiques dans le traitement des données à caractère personnel, modifiée et complétée par la Loi n° 25-11 de 2025, la Loi n° 18-05 du 10 mai 2018 relative au commerce électronique, la Loi n° 09-03 du 25 février 2009 relative à la protection du consommateur et à la répression des fraudes, la Loi n° 15-04 du 1er février 2015 relative à la signature et à la certification électroniques, et le Décret présidentiel n° 20-05 du 20 janvier 2020 relatif à la sécurité des systèmes d'information.

IDENTIFICATION DE L'OPÉRATEUR (MENTIONS LÉGALES)
Le responsable du traitement est : {{OPERATOR_LEGAL_NAME}} — NIF : {{OPERATOR_NIF}} — Registre de commerce (RC) : {{OPERATOR_RC}} — Carte auto-entrepreneur : {{OPERATOR_AUTO_ENTREPRENEUR}} — Adresse : {{OPERATOR_ADDRESS}} — Contact : {{OPERATOR_EMAIL}} — Délégué à la protection des données (DPO) : {{DPO_CONTACT}}. Ces identifiants sont conservés sur les serveurs de la Plateforme et mis à jour automatiquement dans le présent document à chaque modification.

1. Responsable du traitement et Délégué à la protection des données (DPO)
Le responsable du traitement est l'Opérateur de la Plateforme Blasti, dont l'identité légale complète, les numéros d'immatriculation (RC / Auto-entrepreneur, NIF), l'adresse, les coordonnées de support et le contact du Délégué à la protection des données (DPO) sont publiés dans les mentions légales sur blastidz.online.

Blasti effectue les déclarations et demandes d'autorisation préalable auprès de l'Autorité Nationale de Protection des Données à caractère Personnel (ANPDP), tient un registre des activités de traitement et réalise des analyses d'impact (AIPD) lorsque requis. Pour les traitements opérés par une Agence sur les données de ses clients dans le cadre de ses prestations, l'Agence agit en qualité de responsable de traitement indépendant (voir Section 7).

2. Catégories de données collectées
Selon votre profil et votre utilisation de la Plateforme, nous collectons :
- Informations personnelles et compte : nom complet, nom d'utilisateur, adresse e-mail, numéro de téléphone mobile, mot de passe (stocké sous forme de hachage irréversible), adresse physique (agences ou optionnelle pour les clients), wilaya et commune, langue et identifiant utilisateur.
- Localisation : position géographique approximative (wilaya/commune ou localisation approximative de l'appareil si autorisée) pour afficher les agences à proximité.
- Photos et médias : photo de profil ou photos d'établissement téléversées volontairement.
- Vérification et sécurité : codes à usage unique (OTP) envoyés par SMS, WhatsApp ou e-mail, statuts de livraison, journaux d'authentification et adresses IP lors d'événements de sécurité.
- Tickets et activité dans l'application : tickets, réservations, services choisis, guichets, horodatages, annulations, absences (no-shows), historique de visites, avis/notes, favoris, historique de recherche dans l'application et interactions utilisateur avec l'application.
- Données financières et historique d'achat : abonnements, historique d'achat, identifiants de facturation et références de transactions traitées via des prestataires algériens agréés (CIB / EDAHABIA via Chargily). Blasti ne collecte ni ne stocke jamais les numéros complets de cartes bancaires ni les codes secrets.
- Performances de l'application et identifiants d'appareil : identifiants d'appareils (jetons de notifications push FCM, jetons d'appairage pour bornes, PC, écrans TV, imprimantes), version de l'application, journaux de plantage (crash logs), données de diagnostic et autres indicateurs de performance.
- Données d'agence et du personnel : informations légales de l'agence, succursales, horaires, statistiques, rôles, permissions et journaux d'activité du personnel.

3. Finalités et bases légales
Vos données sont traitées uniquement pour des finalités déterminées, explicites et légitimes :
1. Création, authentification et sécurité du compte : exécution du contrat et consentement explicite.
2. Gestion des files d'attente et réservations : émission de tickets, suivi en temps réel et notifications de service (exécution du contrat).
3. Paiements et facturation : gestion des abonnements et obligations comptables et fiscales algériennes.
4. Diagnostic, performance et amélioration : analyse des plantages, diagnostics et statistiques agrégées (intérêt légitime).
5. Sécurité et lutte contre la fraude : protection de la Plateforme et obligations légales.
6. Prospection commerciale (optionnelle) : uniquement sur consentement préalable, distinct et révocable (Article 37 de la Loi 18-07 et Articles 30-31 de la Loi 18-05).

4. Consentement
Lors de la création du compte, votre consentement libre, spécifique et éclairé est recueilli via une case à cocher obligatoire et horodaté (version, date) à titre de preuve conformément à la Loi 18-07. Lorsque le Mode de protection des données personnelles est actif, les adresses IP ne sont pas enregistrées avec les preuves de consentement ni les événements de sécurité (voir Section 9).

5. Partage des données
Nous ne vendons pas vos données personnelles. Elles sont partagées uniquement avec : (a) l'Agence auprès de laquelle vous prenez un ticket ; (b) les prestataires de paiement agréés (Chargily, CIB / EDAHABIA) ; (c) les prestataires techniques (SMS, WhatsApp, e-mail, notifications push, hébergement) liés par des clauses strictes de confidentialité ; (d) les autorités publiques compétentes sur réquisition légale.

6. Transferts internationaux
Conformément à l'Article 44 de la Loi 18-07 (modifiée par la Loi 25-11), aucun transfert hors d'Algérie n'a lieu sans niveau de protection adéquat, autorisation préalable de l'ANPDP ou exception légale, toujours assorti de garanties appropriées.

7. Responsabilité des Agences
Chaque Agence est responsable de traitement indépendant pour la gestion de sa clientèle et l'affichage sur ses écrans en salle, et s'engage à respecter la Loi 18-07/25-11, incluant la minimisation des données sur les écrans publics.

8. Durées de conservation
- Compte : durée d'activité du compte, puis suppression ou anonymisation (sauf obligation légale).
- Codes OTP : quelques minutes ; journaux d'envoi jusqu'à 12 mois.
- Tickets, activité et recherches : jusqu'à 24 mois après la dernière activité, sauf suppression anticipée demandée.
- Facturation et paiements : durée légale commerciale et fiscale algérienne (jusqu'à 10 ans).
- Journaux de sécurité/plantages et preuves de consentement : jusqu'à 12 mois pour la sécurité/plantages ; jusqu'à 10 ans pour les preuves de consentement.

9. Sécurité et notification des violations
Nous appliquons des mesures techniques et organisationnelles conformes à l'Article 38 de la Loi 18-07 : chiffrement en transit (HTTPS/TLS), hachage des mots de passe, contrôle d'accès, sauvegardes et audits. En cas de violation de données présentant un risque pour vos droits, Blasti notifie l'ANPDP dans un délai maximal de cinq (5) jours ainsi que les personnes concernées, conformément à la Loi 25-11. Lorsque l'Opérateur active le Mode de protection des données personnelles, l'enregistrement des adresses IP est suspendu sur toute la Plateforme et seuls les indicateurs techniques strictement nécessaires sont conservés.

10. Vos droits et suppression de compte
Conformément aux Articles 34 à 36 de la Loi 18-07, vous disposez gratuitement des droits d'information, d'accès, de rectification, d'effacement et d'opposition.
- Suppression de compte : vous pouvez supprimer votre compte et vos données à tout moment depuis Paramètres du profil > Supprimer le compte dans l'application, ou via la page dédiée sur blastidz.online.
- Délai de réponse maximal : un (1) mois. Vous pouvez également saisir l'ANPDP (anpdp.dz).

11. Mineurs, Cookies et Modifications
La Plateforme n'est pas destinée aux mineurs non accompagnés (consentement parental requis selon l'Article 7 de la Loi 18-07). Seuls des cookies/éléments locaux strictement techniques sont utilisés (aucun traceur publicitaire). Les modifications substantielles sont notifiées dans la Plateforme. Contact : canaux officiels sur blastidz.online.`,
  },
}
