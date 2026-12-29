import ar from './ar';
import type { TranslationKeys as ArTranslationKeys } from './ar';
import { splitAdditionsByLanguage } from './06128-additions';
import { splitAdditions06129ByLanguage } from './06129-additions';
import { splitAdditions06133ByLanguage } from './06133-additions';
import { splitAdditions06134ByLanguage } from './06134-additions';
import { splitAdditions06136ByLanguage } from './06136-additions';
import { splitAdditions06137ByLanguage } from './06137-additions';
import { splitAdditions06142ByLanguage } from './06142-additions';
import { splitAdditions06143ByLanguage } from './06143-additions';
import { splitAdditions06144ByLanguage } from './06144-additions';
import { splitAdditions06147ByLanguage } from './06147-additions';
import { splitAdditions06148ByLanguage } from './06148-additions';
import { splitAdditions06149ByLanguage } from './06149-additions';
import { splitAdditions06152ByLanguage } from './06152-additions';
import { splitAdditions06153ByLanguage } from './06153-additions';
import { splitAdditions06154ByLanguage } from './06154-additions';
import { splitAdditions06156ByLanguage } from './06156-additions';
import { splitAdditions06157ByLanguage } from './06157-additions';
import { splitAdditions06160ByLanguage } from './06160-additions';
import { splitAdditions06161ByLanguage } from './06161-additions';
import { splitAdditions06164ByLanguage } from './06164-additions';
import { splitAdditions06169ByLanguage } from './06169-additions';

// 0.6.128 — the reservation-redesign/language-controls release ships its 16
// new strings as a standalone additions module (see 06128-additions.ts —
// merged into every dictionary below). The TranslationKeys union is extended
// with them so every t('reserveNow')-style call type-checks while the three
// large dictionary files stay untouched.
// 0.6.129 — same pattern for the first-session welcome dialog strings
// (06129-additions.ts): the release train must stay pushable through the
// GitHub contents API, which replaces whole files only — the ~300KB
// dictionaries cannot be round-tripped.
// 0.6.133 — same pattern for the App Signing section strings
// (06133-additions.ts).
// 0.6.134 — same pattern for the server-side release-build section
// (06134-additions.ts): AAB + release APK pair built and signed ON THE VPS.
// 0.6.136 — same pattern for the VPS build-environment bootstrap strings
// (06136-additions.ts): JDK/keytool/SDK precheck row, env-fix hint card and
// the verify-stored-key button.
// 0.6.137 — same pattern for the Update Messages tab, the signing-key
// security audit panel and the push-default-message hint
// (06137-additions.ts).
const ADDITIONS_06128 = splitAdditionsByLanguage();
const ADDITIONS_06129 = splitAdditions06129ByLanguage();
const ADDITIONS_06133 = splitAdditions06133ByLanguage();
const ADDITIONS_06134 = splitAdditions06134ByLanguage();
const ADDITIONS_06136 = splitAdditions06136ByLanguage();
const ADDITIONS_06137 = splitAdditions06137ByLanguage();
const ADDITIONS_06142 = splitAdditions06142ByLanguage();
const ADDITIONS_06143 = splitAdditions06143ByLanguage();
const ADDITIONS_06144 = splitAdditions06144ByLanguage();
const ADDITIONS_06147 = splitAdditions06147ByLanguage();
const ADDITIONS_06148 = splitAdditions06148ByLanguage();
const ADDITIONS_06149 = splitAdditions06149ByLanguage();
const ADDITIONS_06152 = splitAdditions06152ByLanguage();
const ADDITIONS_06153 = splitAdditions06153ByLanguage();
const ADDITIONS_06154 = splitAdditions06154ByLanguage();
const ADDITIONS_06156 = splitAdditions06156ByLanguage();
const ADDITIONS_06157 = splitAdditions06157ByLanguage();
const ADDITIONS_06160 = splitAdditions06160ByLanguage();
const ADDITIONS_06161 = splitAdditions06161ByLanguage();
const ADDITIONS_06164 = splitAdditions06164ByLanguage();
const ADDITIONS_06169 = splitAdditions06169ByLanguage();
// 0.7.00 — legal v3 + functional account deletion + PDP mode + operator identity
import { splitAdditions0700ByLanguage } from './0700-additions';
const ADDITIONS_0700 = splitAdditions0700ByLanguage();
// 0.7.17 — internal agency chat engine (UI strings)
import { splitAdditions07170ByLanguage } from './07170-additions';
const ADDITIONS_07170 = splitAdditions07170ByLanguage();
// 0.7.18 — strict play-edition payment stripping (playStorePaymentNote is
// direct-editions-only; the play-only "payment unavailable" phrases are gone)
import { splitAdditions07180ByLanguage } from './07180-additions';
const ADDITIONS_07180 = splitAdditions07180ByLanguage();
// 0.7.20 — download engine UI strings (public landing download section)
import { splitAdditions0720ByLanguage } from './0720-additions';
const ADDITIONS_0720 = splitAdditions0720ByLanguage();
// 0.7.24 — logs-manager cleanup (retention + password-gated full wipe) and
// the Google Drive backup target (export/import/retention, ar|fr|en)
import { splitAdditions07240ByLanguage } from './07240-additions';
const ADDITIONS_07240 = splitAdditions07240ByLanguage();
// 0.7.25 — performance monitoring engine (console + home stats card +
// logs-manager monitoring tab), ar|fr|en
import { splitAdditions07250ByLanguage } from './07250-additions';
const ADDITIONS_07250 = splitAdditions07250ByLanguage();
const ADDITIONS = {
  ar: { ...ADDITIONS_06128.ar, ...ADDITIONS_06129.ar, ...ADDITIONS_06133.ar, ...ADDITIONS_06134.ar, ...ADDITIONS_06136.ar, ...ADDITIONS_06137.ar, ...ADDITIONS_06142.ar, ...ADDITIONS_06143.ar, ...ADDITIONS_06144.ar, ...ADDITIONS_06147.ar, ...ADDITIONS_06148.ar, ...ADDITIONS_06149.ar, ...ADDITIONS_06152.ar, ...ADDITIONS_06153.ar, ...ADDITIONS_06154.ar, ...ADDITIONS_06156.ar, ...ADDITIONS_06157.ar, ...ADDITIONS_06160.ar, ...ADDITIONS_06161.ar, ...ADDITIONS_06164.ar, ...ADDITIONS_06169.ar, ...ADDITIONS_0700.ar, ...ADDITIONS_07170.ar, ...ADDITIONS_07180.ar, ...ADDITIONS_0720.ar, ...ADDITIONS_07240.ar, ...ADDITIONS_07250.ar },
  fr: { ...ADDITIONS_06128.fr, ...ADDITIONS_06129.fr, ...ADDITIONS_06133.fr, ...ADDITIONS_06134.fr, ...ADDITIONS_06136.fr, ...ADDITIONS_06137.fr, ...ADDITIONS_06142.fr, ...ADDITIONS_06143.fr, ...ADDITIONS_06144.fr, ...ADDITIONS_06147.fr, ...ADDITIONS_06148.fr, ...ADDITIONS_06149.fr, ...ADDITIONS_06152.fr, ...ADDITIONS_06153.fr, ...ADDITIONS_06154.fr, ...ADDITIONS_06156.fr, ...ADDITIONS_06157.fr, ...ADDITIONS_06160.fr, ...ADDITIONS_06161.fr, ...ADDITIONS_06164.fr, ...ADDITIONS_06169.fr, ...ADDITIONS_0700.fr, ...ADDITIONS_07170.fr, ...ADDITIONS_07180.fr, ...ADDITIONS_0720.fr, ...ADDITIONS_07240.fr, ...ADDITIONS_07250.fr },
  en: { ...ADDITIONS_06128.en, ...ADDITIONS_06129.en, ...ADDITIONS_06133.en, ...ADDITIONS_06134.en, ...ADDITIONS_06136.en, ...ADDITIONS_06137.en, ...ADDITIONS_06142.en, ...ADDITIONS_06143.en, ...ADDITIONS_06144.en, ...ADDITIONS_06147.en, ...ADDITIONS_06148.en, ...ADDITIONS_06149.en, ...ADDITIONS_06152.en, ...ADDITIONS_06153.en, ...ADDITIONS_06154.en, ...ADDITIONS_06156.en, ...ADDITIONS_06157.en, ...ADDITIONS_06160.en, ...ADDITIONS_06161.en, ...ADDITIONS_06164.en, ...ADDITIONS_06169.en, ...ADDITIONS_0700.en, ...ADDITIONS_07170.en, ...ADDITIONS_07180.en, ...ADDITIONS_0720.en, ...ADDITIONS_07240.en, ...ADDITIONS_07250.en },
};

export type TranslationKeys = ArTranslationKeys
  | 'reserveNow' | 'reservationTitle' | 'moreSettings' | 'reserveScheduled'
  | 'noTimeNote' | 'reservationPinNote' | 'timeInPastNote' | 'branchQueueNote'
  | 'closedToday' | 'loginRequired' | 'kioskPrintCustomer' | 'kioskPrintWait'
  | 'billingDocumentLanguage' | 'maps.tapForDirections'
  // 0.7.17 — internal agency chat
  | 'internalChat' | 'chatSubtitle' | 'chatOnlineCount' | 'chatSettings'
  | 'chatSettingsDesc' | 'chatNewConversation' | 'chatNewConversationDesc'
  | 'chatSearchPlaceholder' | 'chatEmptyTitle' | 'chatEmptyDesc'
  | 'chatWelcomeTitle' | 'chatWelcomeDesc' | 'chatPickMembers' | 'chatNoStaff'
  | 'chatDirectConversation' | 'chatGroupConversation' | 'chatGroupNamePlaceholder'
  | 'chatEnableE2ee' | 'chatE2eeExplainShort' | 'chatCreate'
  | 'chatTyping' | 'chatOnlineNow' | 'chatOfflineNow' | 'chatGroupMembers'
  | 'chatOwnerLabel' | 'chatStaffLabel' | 'chatNoMessages' | 'chatLoadOlder'
  | 'chatToday' | 'chatYesterday' | 'chatEdited' | 'chatMessageDeleted'
  | 'chatDeleteMessage' | 'chatDeleteConversation' | 'chatDeleteConfirm'
  | 'chatComposerPlaceholder' | 'chatSend' | 'chatAttachImage' | 'chatAttachVideo'
  | 'chatAttachAudio' | 'chatAttachFile' | 'chatE2eeNotice' | 'chatE2eeComposerNote'
  | 'chatFileTooLarge' | 'chatUploadFailed' | 'chatSendFailed' | 'chatKeyMissing'
  | 'chatOfflineTitle' | 'chatOfflineDesc' | 'chatLockedTitle' | 'chatLockedDesc'
  | 'chatUpgradeCta' | 'chatCloudCopyTitle' | 'chatCloudCopyDesc' | 'chatCloudCopyOn'
  | 'chatCloudCopyOff' | 'chatCloudCopyWarn' | 'chatE2eeDefaultTitle'
  | 'chatE2eeDefaultDesc' | 'chatSettingsReadonly' | 'chatLimitsTitle'
  | 'chatLimitImages' | 'chatLimitAudio' | 'chatLimitVideos' | 'chatLimitFiles'
  | 'chatLimitDaily' | 'chatLimitRetention' | 'chatRetentionLocal' | 'chatQuotaUsedToday'
  | 'adminSubAgencyChat' | 'adminSubAgencyChatHint' | 'adminSubAgencyChatShort'
  | 'downloadEngineBusyTitle' | 'downloadEngineBusyDesc'
  // 0.7.24 — logs-manager cleanup + Google Drive backup target
  | 'logsManagerTabDevices' | 'logsManagerTabQueue' | 'logsManagerTabBootStalls'
  | 'logsCleanupTitle' | 'logsCleanupDesc' | 'logsCleanupRetentionBtn'
  | 'logsCleanupWipeAllBtn' | 'logsCleanupOlderThan' | 'logsCleanupDaysUnit'
  | 'logsCleanupPreviewTitle' | 'logsCleanupScopeVault' | 'logsCleanupScopeAnalysis'
  | 'logsCleanupScopeDaily' | 'logsCleanupScopeTransactions' | 'logsCleanupScopeDevices'
  | 'logsCleanupScopeQueue' | 'logsCleanupScopeDeployLogs' | 'logsCleanupScopeAudit'
  | 'logsCleanupScopeJournal' | 'logsCleanupFilesUnit' | 'logsCleanupRowsUnit'
  | 'logsCleanupPreviewOlder' | 'logsCleanupPreviewAll' | 'logsCleanupProtected'
  | 'logsCleanupPasswordLabel' | 'logsCleanupPasswordHint' | 'logsCleanupRunRetention'
  | 'logsCleanupRunAll' | 'logsCleanupAllWarning' | 'logsCleanupTypeToConfirm'
  | 'logsCleanupDone' | 'logsCleanupDoneDetail' | 'logsCleanupJournalOk'
  | 'logsCleanupJournalFail' | 'logsCleanupFailed' | 'logsCleanupInvalidPassword'
  | 'logsCleanupConfirmTitle'
  | 'backupTargetGdrive' | 'backupGdriveClientId' | 'backupGdriveClientSecret'
  | 'backupGdriveRefreshToken' | 'backupGdriveRootFolder' | 'backupGdriveNote'
  | 'backupGdriveStructure' | 'backupGdriveKeepDb' | 'backupGdriveRetentionDays'
  | 'backupGdriveKeepMedia' | 'backupGdrivePushMedia' | 'backupGdrivePushLogs'
  | 'backupGdrivePushConfigs' | 'backupGdriveBrowse' | 'backupGdriveImport'
  | 'backupGdriveCleanOld' | 'backupGdriveBrowseTitle' | 'backupGdriveQuotaUsed'
  | 'backupGdriveColSnapshot' | 'backupGdriveColStatus' | 'backupGdriveColSize'
  | 'backupGdriveColCreated' | 'backupGdriveStatusComplete' | 'backupGdriveStatusDbOnly'
  | 'backupGdriveStatusPartial' | 'backupGdriveStatusUnknown' | 'backupGdriveEmpty'
  | 'backupGdriveImportStarted' | 'backupGdriveImportNote' | 'backupGdriveCleanStarted'
  | 'backupGdriveCleanNote' | 'backupGdrivePushNowLabel' | 'backupGdriveLoadFailed'
  // 0.6.129 — first-session welcome dialog + account preferences
  | 'onboardingChannelTitle' | 'onboardingChannelDesc'
  | 'notifChannelAppOnly' | 'notifChannelAppOnlyDesc'
  | 'notifChannelSms' | 'notifChannelSmsDesc'
  | 'notifChannelWhatsapp' | 'notifChannelWhatsappDesc'
  | 'notifChannelBoth' | 'notifChannelBothDesc'
  | 'onboardingAlertsTitle' | 'onboardingAlertsDesc' | 'queueEventsTitle'
  | 'ownerAccountPrefsTitle' | 'ownerAccountPrefsDesc'
  // 0.6.133 — Public Apps Settings → App Signing
  | 'publicAppTabSigning' | 'signingTitle' | 'signingDesc' | 'signingStatusTitle'
  | 'signingNotConfigured' | 'signingNotConfiguredDesc' | 'signingConfigured'
  | 'signingNextBuildNote' | 'signingVerified' | 'signingNotVerified'
  | 'signingUpdated' | 'signingFingerprint' | 'signingBuildSource'
  | 'signingBuildSourceUploaded' | 'signingBuildSourceEnv' | 'signingBuildSourceStable'
  | 'signingFileLabel' | 'signingFileAccept' | 'signingAliasLabel' | 'signingStoreTypeLabel'
  | 'signingStoreTypeAuto' | 'signingStorePassLabel' | 'signingKeyPassLabel' | 'signingKeyPassHint'
  | 'signingUploadBtn' | 'signingReplaceBtn' | 'signingRemoveBtn'
  | 'signingMissingFields' | 'signingUploadDone' | 'signingUploadFailed' | 'signingVerifying'
  | 'signingKeytoolHint' | 'signingRemoveConfirmTitle' | 'signingRemoveConfirmDesc'
  | 'signingRemoveConfirmAction' | 'signingRemoved' | 'signingHowToTitle'
  | 'signingHowToCmd' | 'signingHowToDesc' | 'signingHowToPublishDesc'
  | 'signingWarnTitle' | 'signingWarnDesc'
  // 0.6.134 — server-side release build (App Signing → Build on server)
  | 'buildTitle' | 'buildDesc' | 'buildPrecheckTitle' | 'buildPrecheckSigning'
  | 'buildPrecheckJava' | 'buildPrecheckSdk' | 'buildPrecheckGradle'
  | 'buildPrecheckOk' | 'buildPrecheckMissing' | 'buildPrecheckBuildVersion'
  | 'buildBtn' | 'buildBtnRunning' | 'buildCancelBtn' | 'buildStarted'
  | 'buildConflict' | 'buildFailed' | 'buildSucceeded' | 'buildCancelled'
  | 'buildStepQueued' | 'buildStepPrecheck' | 'buildStepWebExport' | 'buildStepCapSync'
  | 'buildStepGradle' | 'buildStepRegister' | 'buildStepDone'
  | 'buildLogTitle' | 'buildArtifactsTitle' | 'buildDraftNote' | 'buildAabNote'
  | 'buildApkNote' | 'buildSameKeyNote'
  // 0.6.136 — VPS build-environment bootstrap (JDK/keytool/SDK)
  | 'buildPrecheckKeytool' | 'buildEnvFixTitle' | 'buildEnvFixDesc'
  | 'buildEnvFixRefresh' | 'signingVerifyNowBtn' | 'signingVerifyOk'
  | 'signingVerifyFailed'
  // 0.6.137 — Update Messages tab + signing security audit + push default
  | 'publicAppTabUpdateMessages' | 'updateMsgTitle' | 'updateMsgDesc'
  | 'updateMsgConfiguredCount' | 'updateMsgConfigured' | 'updateMsgNotConfigured'
  | 'updateMsgPlaceholdersTitle' | 'updateMsgPlaceholdersHint'
  | 'updateMsgKindApp' | 'updateMsgKindAppDesc'
  | 'updateMsgKindDelta' | 'updateMsgKindDeltaDesc'
  | 'updateMsgKindPush' | 'updateMsgKindPushDesc'
  | 'updateMsgPlaceholderEn' | 'updateMsgPlaceholderAr' | 'updateMsgPlaceholderFr'
  | 'updateMsgPreview' | 'updateMsgSave' | 'updateMsgSaved' | 'updateMsgSaveHint'
  | 'updateMsgReset' | 'updateMsgResetHint'
  | 'updateMsgLoadFailed' | 'updateMsgSaveFailed' | 'showPassword' | 'hideQR'
  | 'publicAppPushDefaultHint' | 'publicAppPushDefaultInsert'
  | 'signingSecTitle' | 'signingSecEncrypted' | 'signingSecNotEncrypted'
  | 'signingSecOutsideRepo' | 'signingSecMasterKey' | 'signingSecMasterKeyFile'
  | 'signingSecMasterKeyEnv' | 'signingSecMasterKeyMissing' | 'signingSecPermissions'
  // 0.6.142 — subscription benefits engine + admin billing actions
  | 'adminSubNewPlan' | 'adminSubFreePaidSummary' | 'adminSubLoadFailed'
  | 'adminSubEditorDesc' | 'adminSubIdentity' | 'adminSubNameKeyHint'
  | 'adminSubEnterprisePlan' | 'adminSubCurrency' | 'adminSubBlocked'
  | 'adminSubMaxCountersPerBranch' | 'adminSubMaxQueuesPerBranch'
  | 'adminSubMonthlyTicketsCap' | 'adminSubMaxKiosks' | 'adminSubMaxPrinters'
  | 'adminSubOnlineReservation' | 'adminSubWalkInReservation'
  | 'adminSubDormantLoginAllowed' | 'adminSubAnalyticsLevel'
  | 'adminSubAnalyticsNone' | 'adminSubAnalyticsNoneDesc'
  | 'adminSubAnalyticsBasic' | 'adminSubAnalyticsBasicDesc'
  | 'adminSubAnalyticsAdvanced' | 'adminSubAnalyticsAdvancedDesc'
  | 'adminSubAnalyticsFull' | 'adminSubAnalyticsFullDesc'
  | 'adminSubDiscounts' | 'adminSubDiscount3Months' | 'adminSubDiscount6Months'
  | 'adminSubDiscount12Months' | 'adminSubDiscount24Months' | 'adminSubDiscount36Months'
  | 'adminSubEffectiveMonthly' | 'adminSubCountersShort' | 'adminSubQueuesShort'
  | 'adminSubTicketsShort' | 'adminSubAnalyticsShort' | 'adminSubOnlineShort'
  | 'adminSubWalkInShort' | 'adminSubKiosksShort' | 'adminSubPrintersShort'
  | 'adminSubPriorityShort' | 'adminSubExtendDesc' | 'adminSubStartDate'
  | 'adminSubDormantNotice' | 'adminSubChangePlan' | 'adminSubChangePlanDesc'
  | 'adminSubSelectPlan' | 'adminSubDuration' | 'adminSubAmount'
  | 'adminSubAmountHint' | 'adminSubNote' | 'adminSubNoteHint'
  | 'adminSubNoBillWarning' | 'adminSubPlanChanged' | 'adminSubSamePlan'
  | 'adminSubInvoiceCreated'
  | 'invoiceAdminAdjustment' | 'invoiceAdminActionExtend' | 'invoiceAdminActionPlanChange'
  | 'agencySubDormantTitle' | 'agencySubDormantBody' | 'agencySubDormantRenew'
  | 'agencySubDormantDismiss'
  | 'planBenefitCountersPerBranch' | 'planBenefitQueuesPerBranch'
  | 'planBenefitMonthlyTickets' | 'planBenefitAnalyticsLevel'
  | 'planBenefitAnalyticsNone' | 'planBenefitAnalyticsBasic'
  | 'planBenefitAnalyticsAdvanced' | 'planBenefitAnalyticsFull'
  | 'planBenefitOnlineReservation' | 'planBenefitWalkInReservation'
  | 'planBenefitKioskDevices' | 'planBenefitPrinterDevices'
  | 'planBenefitSearchPriority' | 'planBenefitNotIncluded'
  // 0.6.143 — i18n audit sweep: connection banner, frame controls, log
  // sections, backup/payment failure toasts, dialog/receipt labels
  | 'adminSubBenefits'
  | 'localModeBanner' | 'diagnose' | 'syncPendingItems'
  | 'menu' | 'minimize' | 'maximize' | 'customerNavigation' | 'adminPanel'
  | 'receiptDialogTitle' | 'receiptLoading' | 'receiptLoadFailed'
  | 'receiptPreview' | 'receiptPdf'
  | 'reservationDetailsTitle' | 'reservationDetailsDesc' | 'lastN'
  | 'settingsDeleteConfirm' | 'saveFailed' | 'deleteFailed' | 'resetFailed'
  | 'backupLoadFailed' | 'backupFailed' | 'backupRestoreFailed'
  | 'backupDownloadFailed' | 'backupTargetAddFailed' | 'backupTestFailed'
  | 'backupPushFailed' | 'paymentConfigSaveFailed' | 'reconciliationCompleteFor'
  | 'reconciliationFailed' | 'reconReportLoadFailed' | 'reconUnreconciledLoadFailed'
  | 'webhookCopied' | 'kioskNoDeviceToken' | 'pairingRejectFailed'
  | 'photoStillUploading' | 'removePhoto' | 'backToTop' | 'walkInNoQrToken'
  | 'deviceNameTvPlaceholder' | 'deviceNameKioskPlaceholder'
  | 'copyCode' | 'copyToken' | 'copyUrl' | 'openUrl' | 'clearSearch'
  | 'queueLogEvents' | 'queueLogTicketsTouched' | 'queueLogByPlatform'
  | 'queueLogStream' | 'queueLogAllEvents' | 'queueLogSearchPlaceholder'
  | 'deviceLogEvents' | 'deviceLogDevicesSeen' | 'deviceLogStream'
  | 'deviceLogAllEvents' | 'deviceLogSearchPlaceholder'
  // 0.6.144 — i18n audit round 2 (admin reset page + auth verification/reset flows)
  | 'adminAccountCurrentPassword' | 'adminAccountNewPassword'
  | 'adminAccountConfirmPassword'
  | 'customerName'
  | 'loginWelcomeSub' | 'loginSendResetCode' | 'loginNewHere'
  | 'createAccount' | 'loginSigningIn'
  | 'desktopConsoleTitle' | 'desktopConsoleSubtitle' | 'desktopHeadline'
  | 'desktopBullet1' | 'desktopBullet2' | 'desktopBullet3' | 'desktopAppBadge'
  | 'vstepTitle' | 'vstepSubtitle' | 'vstepEmailLabel' | 'vstepPhoneLabel'
  | 'vstepSentTo' | 'vstepVerifyButton' | 'vstepVerifying' | 'vstepResend'
  | 'vstepResending' | 'vstepResendIn' | 'vstepResent' | 'vstepResendFailed'
  | 'vstepVerifiedChip' | 'vstepPartialDone' | 'vstepChannelEmail'
  | 'vstepChannelPhone' | 'vstepDevChipPrefix' | 'vstepDevChipEmail'
  | 'vstepDevChipPhone' | 'vstepBack'
  | 'vstepErrInvalidCode' | 'vstepErrCodeExpired' | 'vstepErrTooManyAttempts'
  | 'vstepErrNoPendingCode' | 'vstepErrResendCooldown' | 'vstepErrAlreadyVerified'
  | 'vstepErrIncomplete' | 'vstepErrUsernameConflict' | 'vstepErrEmailConflict'
  | 'vstepErrPhoneConflict' | 'vstepErrCloudUnreachable' | 'vstepErrGeneric'
  | 'vstepRemainingAttempts' | 'vstepTokenInvalid'
  // 0.6.147 — storage reorg + AAB→APK conversion + download buttons
  | 'publicAppTabSigningBuild' | 'publicAppTabRelease' | 'publicAppTabInsights'
  | 'publicAppSelectedCount' | 'publicAppSelectAll' | 'publicAppSelectForDownload'
  | 'publicAppDownloadBtn' | 'publicAppDownloadDone' | 'publicAppDownloadFailed'
  | 'publicAppDownloadSelected' | 'publicAppDownloadBatchDone'
  | 'publicAppDownloadBatchFailed' | 'publicAppClearSelection'
  | 'storageDownloadBatch' | 'storageDownloadBatchStarted'
  | 'storageDownloadBatchFailed' | 'storageDownloadBatchNoFiles'
  // 0.6.148 — category landing pages + header category dropdown
  | 'categoriesNav' | 'categoriesNavHint' | 'exploreCategories'
  | 'categoryBackHome' | 'categoryOtherCategories'
  | 'categoryPainTitle' | 'categoryPainSub'
  | 'categoryHowItHelps' | 'categoryStepsTitle' | 'categoryStepsSub'
  | 'categoryFunFactLabel' | 'categoryQuoteLabel'
  | 'categoryCtaTitle' | 'categoryCtaSub' | 'categoryCtaRegister' | 'categoryCtaTalk'
  | 'categoryStatWait' | 'categoryStatCalls' | 'categoryStatShowup'
  // 0.6.149 — manual walk-in custom reservation slot (date & time)
  | 'walkInScheduleSwitch' | 'walkInScheduleSwitchHint' | 'walkInReservationDate'
  | 'walkInReservationTime' | 'walkInSlotInvalidDate' | 'walkInSlotNote'
  // 0.6.152 — AI Services Manager (keys + services)
  | 'aiManagerTitle' | 'aiManagerDesc' | 'aiManagerTabKeys' | 'aiManagerTabServices'
  // 0.6.153 — AI Services Manager → Platform Keys tab (API-key unification)
  | 'aiManagerTabPlatform' | 'aiManagerPlatformLegacyTitle' | 'aiManagerPlatformLegacyDesc'
  | 'aiManagerPlatformLegacyEmpty' | 'aiManagerPlatformImportHint' | 'aiManagerPlatformImport'
  | 'aiManagerPlatformImportAll' | 'aiManagerPlatformImported' | 'aiManagerPlatformAutoBound'
  | 'aiManagerPlatformChannelsTitle' | 'aiManagerPlatformChannelsDesc'
  | 'aiManagerPlatformChannelSms' | 'aiManagerPlatformChannelEmail' | 'aiManagerPlatformChannelWhatsapp'
  | 'aiManagerPlatformEnabled' | 'aiManagerPlatformEnabledHint'
  | 'aiManagerPlatformSave' | 'aiManagerPlatformSaved' | 'aiManagerPlatformTestConn'
  | 'aiManagerPlatformTestOk' | 'aiManagerPlatformTestFail'
  | 'aiManagerPlatformKeyExists' | 'aiManagerPlatformNoKey' | 'aiManagerPlatformNeverTested'
  | 'aiManagerPlatformLoadFailed' | 'aiManagerPlatformRetry'
  | 'aiManagerPlatformMapsTitle' | 'aiManagerPlatformMapsDesc'
  | 'aiManagerPlatformConfigured' | 'aiManagerPlatformNotSet' | 'aiManagerPlatformSource'
  | 'aiManagerPlatformReplace' | 'aiManagerPlatformRemove' | 'aiManagerPlatformRemoved'
  | 'aiManagerPlatformKeySaved' | 'aiManagerPlatformNeedFullKey'
  | 'aiManagerPlatformChargilyTitle' | 'aiManagerPlatformChargilyDesc'
  | 'aiManagerPlatformApiKey' | 'aiManagerPlatformSecretKey'
  | 'aiManagerPlatformChargilyKeyHint' | 'aiManagerPlatformChargilySecretHint'
  | 'aiManagerPlatformMode' | 'aiManagerPlatformSandbox' | 'aiManagerPlatformLive'
  | 'aiManagerPlatformTestCheckout' | 'aiManagerPlatformCheckoutOk'
  | 'aiManagerProvidersRow' | 'aiManagerAddKey' | 'aiManagerNoKeys' | 'aiManagerNoKeysHint'
  | 'aiManagerKeyColumn' | 'aiManagerProviderColumn' | 'aiManagerModelColumn'
  | 'aiManagerStatusColumn' | 'aiManagerActionsColumn' | 'aiManagerStatusActive'
  | 'aiManagerStatusInactive' | 'aiManagerLastTest' | 'aiManagerNeverTested'
  | 'aiManagerTest' | 'aiManagerRefreshModels' | 'aiManagerEdit' | 'aiManagerDelete'
  | 'aiManagerDeleteConfirmTitle' | 'aiManagerDeleteConfirmText' | 'aiManagerEditTitle'
  | 'aiManagerEditKeyHint' | 'aiManagerProvider' | 'aiManagerKeyLabel'
  | 'aiManagerKeyLabelPlaceholder' | 'aiManagerKeyValue' | 'aiManagerKeyValuePlaceholder'
  | 'aiManagerBaseUrl' | 'aiManagerBaseUrlHint' | 'aiManagerTestDiscover'
  | 'aiManagerTestRunning' | 'aiManagerTestOk' | 'aiManagerTestFailed' | 'aiManagerModel'
  | 'aiManagerModelPlaceholder' | 'aiManagerModelsFound' | 'aiManagerModelsStatic'
  | 'aiManagerKeyHint' | 'aiManagerSaveKey' | 'aiManagerKeyAdded' | 'aiManagerKeyUpdated'
  | 'aiManagerKeyDeleted' | 'aiManagerModelSaved' | 'aiManagerKeySaved'
  | 'aiServiceDefaultSection' | 'aiServiceFallbackSection' | 'aiServiceDefaultKey'
  | 'aiServiceDefaultModel' | 'aiServiceFallbackKey' | 'aiServiceFallbackModel'
  | 'aiServiceNoBinding' | 'aiServiceModelAuto' | 'aiServiceTestNow' | 'aiServiceEnabled'
  | 'aiServiceDisabled' | 'aiServiceLastCall' | 'aiServiceNeverCalled'
  | 'aiServiceNotConfigured' | 'aiServiceUsedDefault' | 'aiServiceUsedFallback'
  | 'aiServiceTestFailed' | 'aiServiceSaved' | 'aiServiceBindHint' | 'aiManagerOverviewFailed'
  | 'aiManagerKeysFailed' | 'aiManagerServicesFailed' | 'aiManagerActionFailed'
  | 'aiManagerDeleteFailed'
  // 0.6.154 — releases built by GitHub Actions, signed (resource-limited) on the VPS
  | 'ciBuildTitle' | 'ciBuildDesc' | 'ciSigningReadinessTitle'
  | 'ciTriggerTitle' | 'ciTriggerDesc' | 'ciLimitsNote'
  | 'ciInboxPending' | 'ciProcessInboxBtn' | 'ciInboxProcessed'
  | 'ciQueueTitle' | 'ciQueueEmpty' | 'ciQueuedBadge'
  | 'ciCancelJobBtn' | 'ciJobCancelled'
  | 'ciSignStepResolve' | 'ciSignStepSign' | 'ciSignStepVerify'
  | 'ciSignStepRegister' | 'ciSignStepDone'
  | 'ciPrecheckApksigner' | 'ciPrecheckJarsigner' | 'ciPrecheckKeytool'
  | 'ciKindReleaseApk' | 'ciKindReleaseAab' | 'ciFlowNote'
  // 0.6.156 — AI manager: provider-specific credential fields + model
  // specialty filters (LLM / image / embedding / audio / video chips).
  | 'aiManagerCredentialAccountId'
  | 'aiManagerSpecialtyAll' | 'aiManagerModelSearch' | 'aiManagerModelNoMatch'
  | 'aiManagerSpecialtyLlm' | 'aiManagerSpecialtyImage' | 'aiManagerSpecialtyEmbedding'
  | 'aiManagerSpecialtyAudio' | 'aiManagerSpecialtyVideo' | 'aiManagerSpecialtyOther'
  // 0.6.156 — Environment Manager (Platform Settings, SUPER_ADMIN only).
  | 'settingsEnvSub' | 'settingsEnvSubDesc'
  | 'envManagerScopeApi' | 'envManagerScopeWeb'
  | 'envManagerFileLabel' | 'envManagerFileMissing' | 'envManagerRebuildBadge' | 'envManagerSecurityNote'
  | 'envManagerRequiredBadge' | 'envManagerLockedBadge' | 'envManagerLockedHint' | 'envManagerNotSet'
  | 'envManagerEdit' | 'envManagerDelete' | 'envManagerAddVariable'
  | 'envManagerNewValue' | 'envManagerKeepBlank' | 'envManagerSecretNote' | 'envManagerMultilineNote'
  | 'envManagerInvalidValue' | 'envManagerQueueChange'
  | 'envManagerAddKeyLabel' | 'envManagerAddValueLabel' | 'envManagerMarkSecret' | 'envManagerAddNote'
  | 'envManagerInvalidKeyFormat' | 'envManagerKeyExists'
  | 'envManagerPendingCount' | 'envManagerSaveChanges' | 'envManagerDiscard'
  | 'envManagerSaveTitle' | 'envManagerSaveNote'
  | 'envManagerPasswordLabel' | 'envManagerPasswordNote'
  | 'envManagerReasonLabel' | 'envManagerReasonPlaceholder' | 'envManagerConfirmSave'
  | 'envManagerSaved' | 'envManagerSaveFailed'
  | 'envManagerRestartNeeded' | 'envManagerRebuildNote' | 'envManagerRestartApi'
  | 'envManagerRestartTitle' | 'envManagerRestartNote' | 'envManagerRestartScheduled' | 'envManagerRestartFailed'
  | 'envManagerTestsTitle' | 'envManagerTestDb' | 'envManagerTestEmail' | 'envManagerTestPayments'
  | 'envManagerBackupsTitle' | 'envManagerBackupsEmpty' | 'envManagerDiff' | 'envManagerDiffTitle' | 'envManagerDiffEmpty'
  | 'envManagerRestore' | 'envManagerRestoreConfirmTitle' | 'envManagerRestoreConfirmText'
  | 'envManagerRestored' | 'envManagerRestoreFailed'
  | 'envManagerAuditTitle' | 'envManagerAuditEmpty'
  | 'envManagerLoadFailed' | 'envManagerActionFailed'
  // 0.6.157 — AI Poster Service (agency Poster Studio + dashboard quick action;
  // keys shipped via 06157-additions.ts, union-registered here for strict t()).
  | 'createPoster' | 'createPosterTooltip'
  | 'posterStudioTitle' | 'posterStudioDesc'
  | 'posterTabTemplates' | 'posterTabAiPrompt' | 'posterTabMyPosters'
  | 'posterTemplatesUnlimitedNote' | 'posterSelectTemplate'
  | 'posterPromptPlaceholder' | 'posterPromptHint' | 'posterPresetChips' | 'posterNeedPrompt'
  | 'posterGenerate' | 'posterGenerateFromTemplate' | 'posterGenerateFromPrompt' | 'posterGenerating'
  | 'posterElementsTitle' | 'posterElementName' | 'posterElementLogo' | 'posterElementAddress'
  | 'posterElementPhone' | 'posterElementEmail' | 'posterElementWebsite'
  | 'posterQrTitle' | 'posterQrDownload' | 'posterQrPlay' | 'posterQrJoin' | 'posterQrHint'
  | 'posterSizeTitle' | 'posterSizePortrait' | 'posterSizeLandscape' | 'posterSizeSquare'
  | 'posterUploadTitle' | 'posterUploadHint' | 'posterUploadBtn' | 'posterUploadLocked'
  | 'posterUploadLimit' | 'posterUploadUse' | 'posterUploadClear' | 'posterUploadDelete'
  | 'posterUploadEmpty'
  | 'posterStatusPending' | 'posterStatusGenerating' | 'posterStatusReady' | 'posterStatusFailed'
  | 'posterNoTemplates' | 'posterNoPosters' | 'posterDownload' | 'posterDeleteConfirm'
  | 'posterUsageAi' | 'posterUsageAiUnlimited'
  // 0.6.157 — Posters Manager (super-admin console) + the two subscription
  // plan poster limits (adminSubAiPostersPerMonth / adminSubPosterUploads).
  | 'postersManagerTitle' | 'postersManagerDesc'
  | 'posterAdminTabTemplates' | 'posterAdminTabPrompts' | 'posterAdminTabSettings' | 'posterAdminTabStats'
  | 'posterAdminNewTemplate' | 'posterAdminEditTemplate' | 'posterAdminTemplateName'
  | 'posterAdminNameAr' | 'posterAdminNameFr' | 'posterAdminCategory'
  | 'posterAdminHeadline' | 'posterAdminHeadlineHint' | 'posterAdminUploadArt' | 'posterAdminActive'
  | 'posterAdminSortOrder' | 'posterAdminDeleteConfirm' | 'posterAdminNewPrompt'
  | 'posterAdminPromptLabel' | 'posterAdminPromptText' | 'posterAdminStyleHints'
  | 'posterAdminSettingsHint' | 'posterAdminSettingsSite' | 'posterAdminSettingsDownload'
  | 'posterAdminSettingsPlay' | 'posterAdminSettingsWatermark' | 'posterAdminSettingsSaved'
  | 'posterAdminStatsTotal' | 'posterAdminStatsAi' | 'posterAdminStatsTemplateCount'
  | 'posterAdminStatsThisMonth' | 'posterAdminStatsReady' | 'posterAdminStatsFailed'
  | 'posterAdminStatsCatalog' | 'posterAdminStatsTopAgencies' | 'posterAdminPromptsTitle'
  | 'catGeneral'
  | 'adminSubAiPostersPerMonth' | 'adminSubAiPostersHint'
  | 'adminSubPosterUploads' | 'adminSubPosterUploadsHint'
  | 'adminSubPostersShort' | 'adminSubPosterUploadsShort'
  // 0.6.157 — homepage categories dropdown restyle (themed mega-menu).
  | 'categoriesMenuHint' | 'categoriesMenuOpen' | 'categoriesMenuCta'
  // 0.6.157 — Google-Play universal APK badge (Installers tab + Storage Manager).
  | 'googlePlayArtifactBadge' | 'googlePlayArtifactHint'
  // 0.6.160 — signing-operations record + installer signing labels + dropdown.
  | 'signOpsTitle' | 'signOpsDesc' | 'signOpsEmpty'
  | 'signOpsColArtifact' | 'signOpsColVersion' | 'signOpsColStatus' | 'signOpsColKeyUsed'
  | 'signOpsColCiRun' | 'signOpsColWhen' | 'signOpsViewLog' | 'signOpsLogTitle'
  | 'signOpsDraftRegistered' | 'signOpsQueued' | 'signOpsRunning' | 'signOpsSuccess'
  | 'signOpsFailed' | 'signOpsCancelled' | 'signOpsStillInInbox'
  | 'signStatusSigned' | 'signStatusWrongKey' | 'signStatusUnsigned' | 'signStatusUnverified'
  | 'signVerifyAction' | 'signVerifyOk' | 'signVerifyDone' | 'signVerifyFailed'
  | 'signKeyOfHint' | 'signKeyNotOnFile'
  | 'explorePanelLabel' | 'explorePanelBadge' | 'exploreNewDesignHint'
  // 0.6.161 — public legal section on the home page
  | 'publicLegalTitle' | 'publicLegalSubtitle'
  | 'publicLegalPrivacyDesc' | 'publicLegalAgreementsDesc'
  | 'publicLegalRead' | 'publicLegalLoadError' | 'publicLegalNoDocs'
  | 'publicLegalSectionLabel'
  // 0.6.164 — Fraud Guard + reset section + plans dormant-operations
  | 'fraudGuardTitle' | 'fraudGuardDesc'
  | 'fraudGuardPhoneRegistry' | 'fraudGuardPhoneRegistryDesc'
  | 'fraudGuardEmailNormalization' | 'fraudGuardEmailNormalizationDesc'
  | 'fraudGuardDisposableEmail' | 'fraudGuardDisposableEmailDesc'
  | 'fraudGuardDeviceFingerprint' | 'fraudGuardDeviceFingerprintDesc'
  | 'fraudGuardQrBinding' | 'fraudGuardQrBindingDesc'
  | 'fraudGuardRegistryTitle' | 'fraudGuardRegistryCount' | 'fraudGuardRetiredCount'
  | 'fraudGuardExport' | 'fraudGuardExportDone' | 'fraudGuardExportFailed'
  | 'fraudGuardSaved' | 'fraudGuardSaveFailed' | 'fraudGuardLoadFailed'
  | 'fraudGuardFooterNote'
  | 'resetSectionFraudRegistry'
  | 'adminSubDormantOperations' | 'adminSubDormantOperationsHint'
  // 0.6.169 — subscriptions rebuild + SMS purchase redesign
  | 'stepPlanPeriod' | 'stepConfirm'
  | 'listPrice' | 'prorationCredit' | 'dueToday' | 'continueToPayment' | 'receiptAttached'
  | 'expiresOn'
  | 'subscriptionsSectionTitle' | 'subscriptionsSectionSub'
  | 'perSmsCost' | 'smsInstantNote'
  // 0.6.170 — free-plan activation + plans-filter empty states
  | 'activateFreePlan' | 'freePlanActivated' | 'freePlanInstantNote'
  | 'noUpgradesForPlan' | 'noDowngradesForPlan' | 'noOtherPlans'
  // 0.7.18 — strict play-edition payment stripping: the 0.6.171
  // 'playPaymentsNote' key was DELETED (no payment wording in the Play AAB).
  // playStorePaymentNote renders on the DIRECT editions only.
  | 'playStorePaymentNote' | 'subscriptionExpiredNeutral'
  | 'planFeaturesTitle' | 'planFeaturesDesc'
  | 'subscriptionsSubNeutral' | 'freePlanIncludedNeutral'
  | 'chatLockedNeutral'
  // 0.6.171 — dedicated public legal pages (#/legal/privacy, #/legal/terms)
  | 'publicLegalPageBackHome' | 'publicLegalPageHint' | 'publicLegalAgreementTabs'
  // Public account-deletion instructions page (#/legal/delete-account —
  // unlisted; link shared from the admin Legal & Agreements console)
  | 'deleteAccountHowTitle' | 'deleteAccountHowIntro' | 'deleteAccountHowStepsTitle'
  | 'deleteAccountHowStep1' | 'deleteAccountHowStep2' | 'deleteAccountHowStep3'
  | 'deleteAccountHowStep4' | 'deleteAccountHowStep5'
  | 'deleteAccountWhatTitle' | 'deleteAccountWhat1' | 'deleteAccountWhat2'
  | 'deleteAccountWhat3' | 'deleteAccountWhat4'
  | 'deleteAccountNoAccessTitle' | 'deleteAccountNoAccessDesc'
  | 'deleteAccountRetentionNote'
  | 'adminLegalPublicLinksTitle' | 'adminLegalPublicLinksDesc'
  | 'adminLegalPublicLinksCopied' | 'adminLegalDeleteLinkNote'
  // 0.7.00 — functional account deletion + PDP mode + operator identity
  | 'acctDeleteFlowTitle' | 'acctDeleteFlowIntro' | 'acctDeleteIdentifierLabel'
  | 'acctDeleteSendCode' | 'acctDeleteCodeSentVia' | 'acctDeleteCodeLabel'
  | 'acctDeleteVerify' | 'acctDeleteConfirmTitle' | 'acctDeleteConfirmHint'
  | 'acctDeleteConfirmButton' | 'acctDeleteSuccess' | 'acctDeleteOwnerBlocked'
  | 'acctDeleteNotDelivered' | 'acctDeleteStepOf'
  | 'pdpModeTitle' | 'pdpModeDesc' | 'pdpModeEnable' | 'pdpModeDisable'
  | 'pdpModeActive' | 'pdpModeInactive' | 'pdpModeDisableWarn' | 'pdpModeToggleSaved'
  | 'pdpRegisterNote' | 'pdpRegisterUsernameRule'
  | 'pdpReOnboardTitle' | 'pdpReOnboardBody' | 'pdpReOnboardAccept'
  | 'pdpReOnboardCompleteTitle' | 'pdpReOnboardCompleteBody'
  | 'pdpReOnboardGoProfile' | 'pdpReOnboardLater'
  // 0.7.13 — re-onboarding inline missing-info form + OTP confirmation
  | 'pdpOnboardFullNameLabel' | 'pdpOnboardFullNamePlaceholder' | 'pdpOnboardFullNameHint'
  | 'pdpOnboardEmailLabel' | 'pdpOnboardPhoneLabel' | 'pdpOnboardSubmit'
  | 'pdpOnboardVerifyTitle' | 'pdpOnboardVerifyBody' | 'pdpOnboardCodeFor' | 'pdpOnboardResend'
  | 'operatorIdentityTitle' | 'operatorIdentityDesc' | 'operatorLegalName'
  | 'operatorNif' | 'operatorRc' | 'operatorAutoEntrepreneur' | 'operatorAddress'
  | 'operatorEmail' | 'operatorPhone' | 'operatorDpo' | 'operatorIdentitySaved'
  // 0.7.02 — legal pack upgrade: PDP dashboard card, mode switcher, new
  // operator identity fields, Full-mode document labels
  | 'pdpDashboardCardDesc' | 'pdpDashboardManage' | 'pdpModeActiveBadge'
  | 'legalModeZeroPii' | 'legalModeFull' | 'legalModeSwitchLabel' | 'legalModeCurrentHint'
  | 'adminLegalDocPrivacyFull' | 'adminLegalDocCustomerFull'
  | 'adminLegalDocOwnerFull' | 'adminLegalDocStaffFull'
  | 'operatorLegalStatus' | 'operatorRib'
  | 'operatorDpoName' | 'operatorDpoEmail'
  | 'operatorHostingProvider' | 'operatorHostingCountry'
  | 'operatorAnpdpRef' | 'operatorCommunicationProviders'
  // 0.7.03 — shared-source legal identity (Billing ↔ Legal Affairs) + NIS
  | 'operatorNis' | 'billingLegalSharedSource'
  // 0.7.25 — Performance Monitoring Engine: console (perfMon.*), admin
  // home-page stats card (homeStats.*) and the Logs Manager "Monitoring" tab
  // (logsManagerTabMonitoring + monitoringTab*). Shipped via
  // 07250-additions.ts in the ar|fr|en pipe format — union-registered as a
  // keyof so every key in that file is accepted by the strict t() lookup.
  | keyof typeof ADDITIONS_07250.ar;

export type Language = 'ar' | 'fr' | 'en';

// 0.6.127 perf — BUNDLE: all three dictionaries (~880KB of TS source) used
// to ship statically in the ENTRY CHUNK while only one language is ever
// active at runtime. Arabic (the app default + primary audience) stays
// static so first paint is instant with zero key flashes; French/English
// load as on-demand chunks (kicked at boot from use-language for the stored
// preference) and are cached here. `translations` keeps its old shape via a
// Proxy that falls back to Arabic until the active dictionary lands.
const dictionaries: Partial<Record<Language, Record<TranslationKeys, string>>> = {
  ar: { ...ADDITIONS.ar, ...ar } as Record<TranslationKeys, string>,
};

export const translations: Record<Language, Record<TranslationKeys, string>> = new Proxy(
  dictionaries as Record<Language, Record<TranslationKeys, string>>,
  {
    get(target, prop: string) {
      return target[prop as Language] ?? target.ar;
    },
  }
) as Record<Language, Record<TranslationKeys, string>>;

/** Register a lazily-loaded dictionary (called from use-language). */
export function setDictionary(lang: Language, dict: Record<ArTranslationKeys, string>): void {
  // Re-merge the 0.6.128 additions: a lazily-arriving en/fr chunk replaces
  // the Proxy-fallback entry and must not drop the additions keys.
  dictionaries[lang] = {
    ...(ADDITIONS[lang] as Partial<Record<TranslationKeys, string>>),
    ...dict,
  } as Record<TranslationKeys, string>;
}

export const languageNames: Record<Language, string> = {
  ar: 'العربية',
  fr: 'Français',
  en: 'English',
};

export const isRTL = (lang: Language) => lang === 'ar';

// ─── Agencies Management — per-category terminology engine ───────────────────
// Agency-scoped screens (agency profile, queue, owner dashboard) activate a
// term map via setActiveCategoryTerms() (see hooks/use-category-terms.ts).
// Every t()/translate() call then resolves overridden keys FIRST, so existing
// components render "Patient" instead of "Customer" without any edits.
// Shape: { i18nKey: { ar, en, fr } }.
type TermTriple = { ar: string; en: string; fr: string };
let activeCategoryTerms: Record<string, TermTriple> = {};

export function setActiveCategoryTerms(terms: Record<string, TermTriple> | null | undefined): void {
  activeCategoryTerms = terms ?? {};
}

export function getActiveCategoryTerms(): Record<string, TermTriple> {
  return activeCategoryTerms;
}

export function t(key: TranslationKeys, lang: Language, params?: Record<string, string>): string {
  let str: string;
  const term = activeCategoryTerms[key as string];
  if (term && (term[lang] || term.ar)) {
    str = term[lang] || term.ar;
  } else {
    str = translations[lang]?.[key] ?? translations.ar[key] ?? key;
  }
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
    });
  }
  return str;
}
