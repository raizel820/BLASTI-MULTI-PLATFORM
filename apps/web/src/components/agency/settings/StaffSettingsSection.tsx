'use client';

import { motion } from 'framer-motion';
import {
  Users, Plus, RefreshCw, Loader2, Shield, Edit3, Trash2, CheckCircle2, Copy,
} from 'lucide-react';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { StaffPermissionsEditor, parsePermissions } from '@/components/shared/staff-permissions-editor';
import { toast } from 'sonner';
import type { TranslationKeys } from '@/i18n';

export interface StaffMemberRow {
  id: string;
  role: string;
  joinedAt: string;
  isActive: boolean;
  permissions?: string | Record<string, boolean> | null;
  user: { username: string; fullName: string; role: string; isActive: boolean };
}

export interface StaffBranchOption {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  isMain?: boolean;
}

interface StaffSettingsSectionProps {
  t: (key: TranslationKeys) => string;
  lang: 'ar' | 'fr' | 'en';
  staffList: StaffMemberRow[];
  staffLoading: boolean;
  branchList: StaffBranchOption[];
  addStaffOpen: boolean;
  setAddStaffOpen: (v: boolean) => void;
  addStaffLoading: boolean;
  newStaffUsername: string;
  setNewStaffUsername: (v: string) => void;
  newStaffFullName: string;
  setNewStaffFullName: (v: string) => void;
  newStaffPassword: string;
  setNewStaffPassword: (v: string) => void;
  newStaffRole: 'STAFF' | 'MANAGER';
  setNewStaffRole: (v: 'STAFF' | 'MANAGER') => void;
  newStaffBranchId: string;
  setNewStaffBranchId: (v: string) => void;
  newStaffBranchError: boolean;
  setNewStaffBranchError: (v: boolean) => void;
  resetStaffForm: () => void;
  handleCreateStaff: () => void;
  handleToggleStaffActive: (staffId: string, currentActive: boolean) => void;
  openEditStaffDialog: (staff: StaffMemberRow) => void;
  handleRemoveStaff: (staffId: string) => void;
  credentialsDialogOpen: boolean;
  setCredentialsDialogOpen: (v: boolean) => void;
  createdCredentials: { username: string; password: string } | null;
  setCreatedCredentials: (v: { username: string; password: string } | null) => void;
  credentialsCopied: boolean;
  setCredentialsCopied: (v: boolean) => void;
  editStaffOpen: boolean;
  setEditStaffOpen: (v: boolean) => void;
  setEditingStaffId: (v: string | null) => void;
  editFullName: string;
  setEditFullName: (v: string) => void;
  editRole: 'STAFF' | 'MANAGER';
  setEditRole: (v: 'STAFF' | 'MANAGER') => void;
  editIsActive: boolean;
  setEditIsActive: (v: boolean) => void;
  editPermissions: ReturnType<typeof parsePermissions> | null;
  setEditPermissions: (v: ReturnType<typeof parsePermissions> | null) => void;
  editStaffLoading: boolean;
  handleUpdateStaff: () => void;
}

export function StaffSettingsSection({
  t,
  lang,
  staffList,
  staffLoading,
  branchList,
  addStaffOpen,
  setAddStaffOpen,
  addStaffLoading,
  newStaffUsername,
  setNewStaffUsername,
  newStaffFullName,
  setNewStaffFullName,
  newStaffPassword,
  setNewStaffPassword,
  newStaffRole,
  setNewStaffRole,
  newStaffBranchId,
  setNewStaffBranchId,
  newStaffBranchError,
  setNewStaffBranchError,
  resetStaffForm,
  handleCreateStaff,
  handleToggleStaffActive,
  openEditStaffDialog,
  handleRemoveStaff,
  credentialsDialogOpen,
  setCredentialsDialogOpen,
  createdCredentials,
  setCreatedCredentials,
  credentialsCopied,
  setCredentialsCopied,
  editStaffOpen,
  setEditStaffOpen,
  setEditingStaffId,
  editFullName,
  setEditFullName,
  editRole,
  setEditRole,
  editIsActive,
  setEditIsActive,
  editPermissions,
  setEditPermissions,
  editStaffLoading,
  handleUpdateStaff,
}: StaffSettingsSectionProps) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <Label className="text-sm flex items-center gap-2">
          <Users className="h-4 w-4 text-muted-foreground" />
          {t('staffList')}
        </Label>
        <Dialog open={addStaffOpen} onOpenChange={(open) => { setAddStaffOpen(open); if (!open) resetStaffForm(); }}>
          <DialogTrigger asChild>
            <Button
              size="sm"
              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-8 text-xs"
            >
              <Plus className="h-3.5 w-3.5 me-1" />
              {t('createStaffAccount')}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t('createStaffAccount')}</DialogTitle>
              <DialogDescription className="sr-only">{t('createStaffAccount')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label>{t('staffUsername')}</Label>
                <Input
                  value={newStaffUsername}
                  onChange={(e) => setNewStaffUsername(e.target.value)}
                  placeholder={t('enterUsername')}
                  className="h-11"
                  dir="ltr"
                />
              </div>
              <div className="space-y-2">
                <Label>{t('staffFullName')}</Label>
                <Input
                  value={newStaffFullName}
                  onChange={(e) => setNewStaffFullName(e.target.value)}
                  placeholder={t('staffFullName')}
                  className="h-11"
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>{t('staffInitialPassword')}</Label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
                    onClick={() => {
                      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
                      let pwd = '';
                      for (let i = 0; i < 8; i++) {
                        pwd += chars.charAt(Math.floor(Math.random() * chars.length));
                      }
                      setNewStaffPassword(pwd);
                    }}
                  >
                    <RefreshCw className="h-3 w-3 me-1" />
                    {t('generatePassword')}
                  </Button>
                </div>
                <Input
                  type="text"
                  value={newStaffPassword}
                  onChange={(e) => setNewStaffPassword(e.target.value)}
                  placeholder={t('passwordMinLength')}
                  className="h-11"
                  dir="ltr"
                />
              </div>
              <div className="space-y-2">
                <Label>{t('staffRoleSelect')}</Label>
                <Select value={newStaffRole} onValueChange={(v) => setNewStaffRole(v as 'STAFF' | 'MANAGER')}>
                  <SelectTrigger className="h-11">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="STAFF">{t('staffRoleStaff')}</SelectItem>
                    <SelectItem value="MANAGER">{t('staffRoleManager')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label className={newStaffBranchError ? 'text-red-600 dark:text-red-400' : undefined}>
                  {t('branch')}
                  <span className="text-red-500 ms-0.5">*</span>
                </Label>
                <Select
                  value={newStaffBranchId || undefined}
                  onValueChange={(v) => { setNewStaffBranchId(v); setNewStaffBranchError(false); }}
                >
                  <SelectTrigger className={`h-11 ${newStaffBranchError ? 'border-red-400 dark:border-red-500' : ''}`}>
                    <SelectValue placeholder={t('selectBranch')} />
                  </SelectTrigger>
                  <SelectContent>
                    {branchList.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-muted-foreground">{t('noBranches')}</div>
                    ) : (
                      branchList.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {(lang === 'ar' && b.nameAr) || (lang === 'fr' && b.nameFr) || b.name}
                          {b.isMain ? ` — ${t('mainBranch')}` : ''}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
                {newStaffBranchError && (
                  <p className="text-[11px] text-red-500">{t('staffBranchRequired')}</p>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setAddStaffOpen(false); resetStaffForm(); }}>
                {t('cancel')}
              </Button>
              <Button
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={handleCreateStaff}
                disabled={addStaffLoading || !newStaffUsername.trim() || !newStaffFullName.trim() || !newStaffPassword}
              >
                {addStaffLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : null}
                {t('submit')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {staffLoading ? (
        <div className="space-y-2">
          {[...Array(2)].map((_, i) => (
            <Skeleton key={i} className="h-14 rounded-xl" />
          ))}
        </div>
      ) : staffList.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-4">{t('noData')}</p>
      ) : (
        <div className="space-y-2 max-h-[60dvh] md:max-h-96 overflow-y-auto">
          {staffList.map((staff) => {
            const isOwner = staff.role === 'OWNER';
            const isUserActive = staff.user.isActive;
            return (
              <motion.div
                key={staff.id}
                initial={{ opacity: 0.95 }}
                animate={{ opacity: 1 }}
                className={`flex items-center justify-between p-3 rounded-xl transition-colors hover:bg-gray-100 dark:hover:bg-gray-800/50 ${
                  !isUserActive ? 'bg-gray-50/50 dark:bg-gray-900/30 opacity-70' : 'bg-gray-50 dark:bg-gray-900/50'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className={`h-9 w-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
                    isOwner
                      ? 'bg-amber-100 dark:bg-amber-900/30'
                      : staff.role === 'MANAGER'
                        ? 'bg-purple-100 dark:bg-purple-900/30'
                        : 'bg-emerald-100 dark:bg-emerald-900/30'
                  }`}>
                    <Shield className={`h-4.5 w-4.5 ${
                      isOwner
                        ? 'text-amber-700 dark:text-amber-400'
                        : staff.role === 'MANAGER'
                          ? 'text-purple-700 dark:text-purple-400'
                          : 'text-emerald-700 dark:text-emerald-400'
                    }`} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground truncate">{staff.user.fullName}</p>
                      {isOwner && (
                        <span className="text-[9px] font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('ownerRole')}</span>
                      )}
                      {!isOwner && staff.role === 'MANAGER' && (
                        <span className="text-[9px] font-bold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('staffRoleManager')}</span>
                      )}
                      {!isOwner && staff.role === 'STAFF' && (
                        <span className="text-[9px] font-bold bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('staffRoleStaff')}</span>
                      )}
                      {!isUserActive && (
                        <span className="text-[9px] font-bold bg-gray-200 dark:bg-gray-700/60 text-gray-500 dark:text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">{t('inactive')}</span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">@{staff.user.username}</p>
                    {staff.user.role === 'AGENCY_STAFF' && !isOwner && (
                      <p className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5">{t('initialAccountCreated')}</p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-shrink-0">
                  <span className="text-[10px] text-muted-foreground hidden sm:inline me-1">
                    {new Date(staff.joinedAt).toLocaleDateString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US')}
                  </span>
                  {!isOwner && (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isUserActive}
                      aria-label={isUserActive ? t('active') : t('inactive')}
                      onClick={() => handleToggleStaffActive(staff.id, isUserActive)}
                      className={`relative inline-flex h-6 w-11 flex-shrink-0 rounded-full transition-colors duration-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:ring-offset-2 dark:focus:ring-offset-gray-900 cursor-pointer ${
                        isUserActive
                          ? 'bg-emerald-500 shadow-inner shadow-emerald-600/30'
                          : 'bg-gray-300 dark:bg-gray-600 shadow-inner shadow-gray-400/30'
                      }`}
                    >
                      <span
                        className={`pointer-events-none absolute top-[2px] h-5 w-5 rounded-full shadow-md bg-white transition-all duration-300 ease-in-out ${
                          isUserActive ? 'start-[22px]' : 'start-[2px]'
                        }`}
                      />
                    </button>
                  )}
                  {!isOwner && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                      onClick={() => openEditStaffDialog(staff)}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {!isOwner && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 w-7 p-0 text-red-500 hover:text-red-600"
                          aria-label={t('delete')}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent className="sm:max-w-md">
                        <AlertDialogHeader>
                          <AlertDialogTitle>{t('delete')}</AlertDialogTitle>
                          <AlertDialogDescription>
                            {lang === 'ar'
                              ? `هل أنت متأكد من إزالة الموظف «${staff.user.fullName}» من الوكالة؟`
                              : lang === 'fr'
                              ? `Voulez-vous vraiment retirer « ${staff.user.fullName} » de l'agence ?`
                              : `Are you sure you want to remove "${staff.user.fullName}" from this agency?`}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                          <AlertDialogAction
                            className="bg-red-600 hover:bg-red-700 text-white"
                            onClick={() => handleRemoveStaff(staff.id)}
                          >
                            {t('delete')}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </motion.div>
            );
          })}
        </div>
      )}

      {/* Staff Credentials Success Dialog */}
      <Dialog open={credentialsDialogOpen} onOpenChange={(open) => { setCredentialsDialogOpen(open); if (!open) setCreatedCredentials(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-emerald-500" />
              {t('staffAccountCreated')}
            </DialogTitle>
            <DialogDescription>{t('credentialsShareHint')}</DialogDescription>
          </DialogHeader>
          {createdCredentials && (
            <div className="space-y-4 py-2">
              <div className="p-4 rounded-xl bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20 border border-emerald-200 dark:border-emerald-800/30">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs text-muted-foreground">{t('username')}</p>
                      <p className="text-sm font-semibold text-foreground" dir="ltr">{createdCredentials.username}</p>
                    </div>
                  </div>
                  <div className="h-px bg-emerald-200 dark:bg-emerald-800/30" />
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs text-muted-foreground">{t('password')}</p>
                      <p className="text-sm font-semibold text-foreground" dir="ltr">{createdCredentials.password}</p>
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex gap-2">
                <Button
                  className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                  onClick={async () => {
                    const text = `${t('username')}: ${createdCredentials.username}\n${t('password')}: ${createdCredentials.password}`;
                    try {
                      await navigator.clipboard.writeText(text);
                      setCredentialsCopied(true);
                      toast.success(t('credentialsCopied'));
                      setTimeout(() => setCredentialsCopied(false), 2000);
                    } catch {
                      toast.error(t('error'));
                    }
                  }}
                >
                  {credentialsCopied ? (
                    <>
                      <CheckCircle2 className="h-4 w-4 me-1" />
                      {t('copied')}
                    </>
                  ) : (
                    <>
                      <Copy className="h-4 w-4 me-1" />
                      {t('copyCredentials')}
                    </>
                  )}
                </Button>
              </div>
              <p className="text-xs text-amber-600 dark:text-amber-400 text-center">
                {t('credentialsWarning')}
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Edit Staff Dialog */}
      <Dialog open={editStaffOpen} onOpenChange={(open) => { setEditStaffOpen(open); if (!open) setEditingStaffId(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('editStaffMember')}</DialogTitle>
            <DialogDescription className="sr-only">{t('editStaffMember')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t('staffFullName')}</Label>
              <Input
                value={editFullName}
                onChange={(e) => setEditFullName(e.target.value)}
                placeholder={t('staffFullName')}
                className="h-11"
              />
            </div>
            <div className="space-y-2">
              <Label>{t('staffRoleSelect')}</Label>
              <Select value={editRole} onValueChange={(v) => setEditRole(v as 'STAFF' | 'MANAGER')}>
                <SelectTrigger className="h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="STAFF">{t('staffRoleStaff')}</SelectItem>
                  <SelectItem value="MANAGER">{t('staffRoleManager')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{t('status')}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{editIsActive ? t('active') : t('inactive')}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={editIsActive}
                onClick={() => setEditIsActive(!editIsActive)}
                className={`relative inline-flex h-7 w-12 flex-shrink-0 rounded-full transition-colors duration-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:ring-offset-2 dark:focus:ring-offset-gray-900 cursor-pointer ${
                  editIsActive
                    ? 'bg-emerald-500 shadow-inner shadow-emerald-600/30'
                    : 'bg-gray-300 dark:bg-gray-600 shadow-inner shadow-gray-400/30'
                }`}
              >
                <span
                  className={`pointer-events-none absolute top-[3px] h-5 w-5 rounded-full shadow-md bg-white transition-all duration-300 ease-in-out ${
                    editIsActive ? 'start-[25px]' : 'start-[3px]'
                  }`}
                />
              </button>
            </div>
            {editPermissions && (
              <div className="mt-2">
                <Separator className="mb-3" />
                <p className="text-sm font-semibold text-foreground mb-2 flex items-center gap-2">
                  <Shield className="h-4 w-4 text-emerald-600" />
                  {t('permissions') || 'Permissions'}
                </p>
                <div className="max-h-64 overflow-y-auto">
                  <StaffPermissionsEditor
                    permissions={editPermissions}
                    onChange={setEditPermissions}
                    staffRole={editRole}
                  />
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setEditStaffOpen(false); setEditingStaffId(null); }}>
              {t('cancel')}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={handleUpdateStaff}
              disabled={editStaffLoading || !editFullName.trim()}
            >
              {editStaffLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : null}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
