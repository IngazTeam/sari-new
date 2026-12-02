import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { CheckCircle2, XCircle, Clock, Phone, Building2, Calendar, Server, Plus, RefreshCw, Archive, AlertTriangle } from 'lucide-react';

import { useTranslation } from 'react-i18next';
export default function WhatsAppRequestsPage() {
  const { t } = useTranslation();

  const [selectedRequest, setSelectedRequest] = useState<any>(null);
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false);
  
  // Form state
  const [instanceId, setInstanceId] = useState('');
  const [token, setToken] = useState('');
  const [apiUrl, setApiUrl] = useState('https://api.green-api.com');
  const [adminNotes, setAdminNotes] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');

  // Pool management state
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const [bulkLines, setBulkLines] = useState('');
  const [singleInstanceId, setSingleInstanceId] = useState('');
  const [singleToken, setSingleToken] = useState('');
  const [singleApiUrl, setSingleApiUrl] = useState('https://api.green-api.com');
  const [singleNotes, setSingleNotes] = useState('');

  const { data: requests, isLoading, refetch } = trpc.whatsappRequests.listAll.useQuery();
  const approveMutation = trpc.whatsappRequests.approve.useMutation();
  const rejectMutation = trpc.whatsappRequests.reject.useMutation();

  const poolSummaryQuery = trpc.whatsappPool.summary.useQuery();
  const poolListQuery = trpc.whatsappPool.list.useQuery();
  const addBulkPoolMutation = trpc.whatsappPool.addBulk.useMutation();
  const retirePoolMutation = trpc.whatsappPool.retire.useMutation();
  const recyclePoolMutation = trpc.whatsappPool.recycle.useMutation();
  const [busyPoolId, setBusyPoolId] = useState<number | null>(null);

  const refetchPool = () => {
    poolSummaryQuery.refetch();
    poolListQuery.refetch();
  };

  const handleAddBulkPool = () => {
    const entries: Array<{ instanceId: string; token: string; apiUrl?: string; notes?: string }> = [];
    if (singleInstanceId.trim() && singleToken.trim()) {
      entries.push({
        instanceId: singleInstanceId.trim(),
        token: singleToken.trim(),
        apiUrl: singleApiUrl.trim() || 'https://api.green-api.com',
        ...(singleNotes.trim() ? { notes: singleNotes.trim() } : {}),
      });
    }
    const lines = bulkLines
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      const [idPart, tokenPart, urlPart, ...noteParts] = line.split(',').map((p) => p.trim());
      if (!idPart || !tokenPart) {
        toast.error(`صيغة غير صالحة في السطر: ${line}`);
        return;
      }
      const notesJoined = noteParts.join(',').trim();
      entries.push({
        instanceId: idPart,
        token: tokenPart,
        apiUrl: urlPart || 'https://api.green-api.com',
        ...(notesJoined ? { notes: notesJoined } : {}),
      });
    }

    if (entries.length === 0) {
      toast.error('يرجى إدخال Instance ID و Token واحد على الأقل');
      return;
    }

    addBulkPoolMutation.mutate(
      { entries },
      {
        onSuccess: (res) => {
          toast.success(`تمت إضافة ${res.added} قناة${res.skippedDuplicates ? ` (تم تخطي ${res.skippedDuplicates} مكررة)` : ''}`);
          setPoolDialogOpen(false);
          setBulkLines('');
          setSingleInstanceId('');
          setSingleToken('');
          setSingleApiUrl('https://api.green-api.com');
          setSingleNotes('');
          refetchPool();
        },
        onError: (err: any) => {
          toast.error(err?.message || 'فشل إضافة القنوات للمجمع');
        },
      }
    );
  };

  const handleRetirePool = (id: number) => {
    setBusyPoolId(id);
    retirePoolMutation.mutate(
      { id },
      {
        onSuccess: () => {
          toast.success('تم تقاعد القناة بنجاح');
          refetchPool();
        },
        onError: (err: any) => toast.error(err?.message || 'فشل تقاعد القناة'),
        onSettled: () => setBusyPoolId(null),
      }
    );
  };

  const handleRecyclePool = (id: number) => {
    setBusyPoolId(id);
    recyclePoolMutation.mutate(
      { id },
      {
        onSuccess: () => {
          toast.success('تمت إعادة تدوير القناة وتنظيفها وإعادتها للمجمع');
          refetchPool();
        },
        onError: (err: any) => toast.error(err?.message || 'فشل إعادة تدوير القناة'),
        onSettled: () => setBusyPoolId(null),
      }
    );
  };


  // Filter requests by status
  const pendingRequests = requests?.filter((r: any) => r.status === 'pending') || [];
  const approvedRequests = requests?.filter((r: any) => r.status === 'approved') || [];
  const rejectedRequests = requests?.filter((r: any) => r.status === 'rejected') || [];
  const completedRequests = requests?.filter((r: any) => r.status === 'completed' || r.status === 'connected') || [];

  const handleApprove = () => {
    if (!selectedRequest) return;
    if (!instanceId || !token) {
      toast.error(t('toast.common.msg8'));
      return;
    }

    approveMutation.mutate(
      {
        requestId: selectedRequest.id,
        instanceId: instanceId,
        token: token,
        apiUrl: apiUrl || 'https://api.green-api.com',
        adminNotes: adminNotes || undefined,
      },
      {
        onSuccess: () => {
          toast.success(t('toast.common.msg18'));
          setApproveDialogOpen(false);
          resetForm();
          refetch();
        },
        onError: (error: any) => {
          toast.error(error.message || 'فشلت الموافقة على الطلب');
        },
      }
    );
  };

  const handleReject = () => {
    if (!selectedRequest) return;
    if (!rejectionReason) {
      toast.error(t('toast.common.msg23'));
      return;
    }

    rejectMutation.mutate(
      {
        requestId: selectedRequest.id,
        rejectionReason: rejectionReason,
      },
      {
        onSuccess: () => {
          toast.success(t('toast.common.msg21'));
          setRejectDialogOpen(false);
          resetForm();
          refetch();
        },
        onError: (error: any) => {
          toast.error(error.message || 'فشل رفض الطلب');
        },
      }
    );
  };

  const resetForm = () => {
    setInstanceId('');
    setToken('');
    setApiUrl('https://api.green-api.com');
    setAdminNotes('');
    setRejectionReason('');
    setSelectedRequest(null);
  };

  const openApproveDialog = (request: any) => {
    setSelectedRequest(request);
    setApproveDialogOpen(true);
  };

  const openRejectDialog = (request: any) => {
    setSelectedRequest(request);
    setRejectDialogOpen(true);
  };

  const getStatusBadge = (status: string) => {
    const variants: Record<string, { variant: any; icon: any; label: string }> = {
      pending: { variant: 'secondary', icon: Clock, label: 'قيد الانتظار' },
      approved: { variant: 'default', icon: CheckCircle2, label: 'تمت الموافقة' },
      rejected: { variant: 'destructive', icon: XCircle, label: 'مرفوض' },
      completed: { variant: 'outline', icon: CheckCircle2, label: 'مكتمل' },
      connected: { variant: 'default', icon: CheckCircle2, label: 'متصل' },
    };

    // Handle unknown status gracefully
    const config = variants[status?.toLowerCase()] || { variant: 'secondary', icon: Clock, label: status || 'غير معروف' };
    const Icon = config.icon;

    return (
      <Badge variant={config.variant} className="gap-1">
        <Icon className="h-3 w-3" />
        {config.label}
      </Badge>
    );
  };

  if (isLoading) {
    return (
      <div className="container py-8">
        <div className="text-center">{t('adminWhatsAppRequestsPagePage.text0')}</div>
      </div>
    );
  }

  const poolSummary = poolSummaryQuery.data ?? { available: 0, assigned: 0, retired: 0, total: 0 };
  const poolRows = poolListQuery.data ?? [];
  const isPoolLow = poolSummary.available <= 3;

  return (
    <div className="container py-8 space-y-6" dir="rtl">
      <div>
        <h1 className="text-3xl font-bold">{t('adminWhatsAppRequestsPagePage.text1')}</h1>
        <p className="text-muted-foreground">{t('adminWhatsAppRequestsPagePage.text2')}</p>
      </div>

      {/* مجمع أرقام Green API الجاهزة (Instance Pool) */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Server className="h-5 w-5 text-primary" />
              مجمع أرقام Green API الجاهزة (Instance Pool)
            </CardTitle>
            <CardDescription>
              يتم سحب القنوات المتاحة تلقائياً عند طلب أي تاجر للربط دون انتظار موافقة يدوية
            </CardDescription>
          </div>
          <Button onClick={() => setPoolDialogOpen(true)} className="gap-2">
            <Plus className="h-4 w-4" />
            إضافة أرقام للمجمع
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {isPoolLow && (
            <div className={`flex items-center gap-2 rounded-lg border p-3 text-sm ${
              poolSummary.available === 0
                ? 'border-destructive/40 bg-destructive/10 text-destructive'
                : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            }`}>
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {poolSummary.available === 0
                  ? 'تنبيه حرج: المجمع فارغ حالياً — سيتعطل التفعيل الفوري للتجار الجدد حتى إضافة قنوات جديدة.'
                  : `تنبيه انخفاض المخزون: تبقّى ${poolSummary.available} قنوات متاحة فقط في المجمع. يُرجى تزويد المجمع بقنوات جديدة.`}
              </span>
            </div>
          )}

          {/* KPI Summary Row */}
          <div className="grid gap-3 grid-cols-2 md:grid-cols-4">
            <div className={`rounded-lg border p-3 ${
              poolSummary.available === 0
                ? 'border-destructive/50 bg-destructive/5'
                : isPoolLow
                ? 'border-amber-500/50 bg-amber-500/5'
                : 'border-emerald-500/30 bg-emerald-500/5'
            }`}>
              <div className="text-xs text-muted-foreground">متاحة (Available)</div>
              <div className={`text-2xl font-bold ${
                poolSummary.available === 0
                  ? 'text-destructive'
                  : isPoolLow
                  ? 'text-amber-600'
                  : 'text-emerald-600'
              }`}>
                {poolSummary.available}
              </div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="text-xs text-muted-foreground">مخصصة للتجار (Assigned)</div>
              <div className="text-2xl font-bold">{poolSummary.assigned}</div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="text-xs text-muted-foreground">متقاعدة (Retired)</div>
              <div className="text-2xl font-bold text-muted-foreground">{poolSummary.retired}</div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="text-xs text-muted-foreground">الإجمالي (Total)</div>
              <div className="text-2xl font-bold">{poolSummary.total}</div>
            </div>
          </div>

          {/* Pool Table */}
          {poolListQuery.isLoading ? (
            <div className="py-6 text-center text-sm text-muted-foreground">جاري تحميل المجمع...</div>
          ) : poolRows.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              لا توجد قنوات في المجمع بعد. اضغط «إضافة أرقام للمجمع» للبدء.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm text-right">
                <thead className="bg-muted/50 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Instance ID</th>
                    <th className="px-3 py-2.5 font-medium">Token</th>
                    <th className="px-3 py-2.5 font-medium">API URL</th>
                    <th className="px-3 py-2.5 font-medium">الحالة</th>
                    <th className="px-3 py-2.5 font-medium">التاجر المخصص</th>
                    <th className="px-3 py-2.5 font-medium">ملاحظات</th>
                    <th className="px-3 py-2.5 font-medium">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {poolRows.map((item) => {
                    const isBusy = busyPoolId === item.id;
                    return (
                      <tr key={item.id} className="hover:bg-muted/20">
                        <td className="px-3 py-2.5 font-mono text-xs">{item.instanceId}</td>
                        <td className="px-3 py-2.5 font-mono text-xs text-muted-foreground">{item.tokenMasked}</td>
                        <td className="px-3 py-2.5 text-xs text-muted-foreground">{item.apiUrl}</td>
                        <td className="px-3 py-2.5">
                          <Badge
                            variant={
                              item.status === 'available'
                                ? 'default'
                                : item.status === 'assigned'
                                ? 'secondary'
                                : 'outline'
                            }
                          >
                            {item.status === 'available'
                              ? 'متاح'
                              : item.status === 'assigned'
                              ? 'مخصص'
                              : 'متقاعد'}
                          </Badge>
                        </td>
                        <td className="px-3 py-2.5 text-xs">
                          {item.assignedMerchantId ? `#${item.assignedMerchantId}` : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-xs text-muted-foreground max-w-[200px] truncate">
                          {item.notes || '—'}
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex flex-wrap gap-1.5">
                            {item.status !== 'retired' && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                onClick={() => handleRetirePool(item.id)}
                                className="h-7 gap-1 px-2 text-xs"
                              >
                                <Archive className="h-3 w-3" />
                                {isBusy && retirePoolMutation.isPending ? 'جاري...' : 'تقاعد (Retire)'}
                              </Button>
                            )}
                            {item.status !== 'available' && (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={isBusy}
                                onClick={() => handleRecyclePool(item.id)}
                                className="h-7 gap-1 px-2 text-xs"
                              >
                                <RefreshCw className={`h-3 w-3 ${isBusy && recyclePoolMutation.isPending ? 'animate-spin' : ''}`} />
                                {isBusy && recyclePoolMutation.isPending ? 'جاري التدوير...' : 'إعادة تدوير نظيفة'}
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Statistics Cards */}
      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium">{t('adminWhatsAppRequestsPagePage.text3')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{pendingRequests.length}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium">{t('adminWhatsAppRequestsPagePage.text4')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{approvedRequests.length}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium">{t('adminWhatsAppRequestsPagePage.text5')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{rejectedRequests.length}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium">{t('adminWhatsAppRequestsPagePage.text6')}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{completedRequests.length}</div>
          </CardContent>
        </Card>
      </div>

      {/* Pending Requests */}
      {pendingRequests.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>{t('adminWhatsAppRequestsPagePage.text7')}</CardTitle>
            <CardDescription>{t('adminWhatsAppRequestsPagePage.text8')}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {pendingRequests.map((request) => (
                <div
                  key={request.id}
                  className="flex items-center justify-between p-4 border rounded-lg"
                >
                  <div className="space-y-1 flex-1">
                    <div className="flex items-center gap-2">
                      <Building2 className="h-4 w-4 text-muted-foreground" />
                      <span className="font-medium">{t('adminWhatsAppRequestsPagePage.text9', { var0: request.merchantId })}</span>
                      {getStatusBadge(request.status)}
                    </div>
                    {(request.phoneNumber || request.businessName) && (
                      <div className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Phone className="h-3 w-3" />
                        {request.phoneNumber || request.businessName}
                      </div>
                    )}
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Calendar className="h-3 w-3" />
                      {new Date(request.createdAt).toLocaleDateString('ar-SA')}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      onClick={() => openApproveDialog(request)}
                    >
                      موافقة
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openRejectDialog(request)}
                    >
                      رفض
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* All Requests */}
      <Card>
        <CardHeader>
          <CardTitle>{t('adminWhatsAppRequestsPagePage.text10')}</CardTitle>
          <CardDescription>{t('adminWhatsAppRequestsPagePage.text11')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            {requests && requests.length > 0 ? (
              requests.map((request) => (
                <div
                  key={request.id}
                  className="flex items-center justify-between p-4 border rounded-lg"
                >
                  <div className="space-y-1 flex-1">
                    <div className="flex items-center gap-2">
                      <Building2 className="h-4 w-4 text-muted-foreground" />
                      <span className="font-medium">{t('adminWhatsAppRequestsPagePage.text12', { var0: request.merchantId })}</span>
                      {getStatusBadge(request.status)}
                    </div>
                    {(request.phoneNumber || request.businessName) && (
                      <div className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Phone className="h-3 w-3" />
                        {request.phoneNumber || request.businessName}
                      </div>
                    )}
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Calendar className="h-3 w-3" />
                      {new Date(request.createdAt).toLocaleDateString('ar-SA')}
                    </div>

                    {request.rejectionReason && (
                      <div className="text-sm text-destructive">
                        سبب الرفض: {request.rejectionReason}
                      </div>
                    )}
                  </div>
                  {/* أزرار الإجراءات للطلبات قيد الانتظار */}
                  {request.status === 'pending' && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => openApproveDialog(request)}
                      >
                        موافقة
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openRejectDialog(request)}
                      >
                        رفض
                      </Button>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="text-center text-muted-foreground py-8">{t('whatsAppRequestsPage.auto_0')}</div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Approve Dialog */}
      <Dialog open={approveDialogOpen} onOpenChange={setApproveDialogOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>{t('adminWhatsAppRequestsPagePage.text13')}</DialogTitle>
            <DialogDescription>{t('whatsAppRequestsPage.auto_1')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="instanceId">Instance ID *</Label>
              <Input
                id="instanceId"
                placeholder="7103123456"
                value={instanceId}
                onChange={(e) => setInstanceId(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="token">API Token *</Label>
              <Input
                id="token"
                placeholder="abc123def456..."
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="apiUrl">API URL</Label>
              <Input
                id="apiUrl"
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="adminNotes">{t('adminWhatsAppRequestsPagePage.text14')}</Label>
              <Textarea
                id="adminNotes"
                placeholder={t('adminWhatsAppRequestsPagePage.text15')}
                value={adminNotes}
                onChange={(e) => setAdminNotes(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setApproveDialogOpen(false)}>
              إلغاء
            </Button>
            <Button onClick={handleApprove} disabled={approveMutation.isPending}>
              {approveMutation.isPending ? 'جاري الموافقة...' : 'موافقة'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject Dialog */}
      <Dialog open={rejectDialogOpen} onOpenChange={setRejectDialogOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>{t('adminWhatsAppRequestsPagePage.text16')}</DialogTitle>
            <DialogDescription>{t('whatsAppRequestsPage.auto_2')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="rejectionReason">{t('adminWhatsAppRequestsPagePage.text17')}</Label>
              <Textarea
                id="rejectionReason"
                placeholder={t('adminWhatsAppRequestsPagePage.text18')}
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectDialogOpen(false)}>
              إلغاء
            </Button>
            <Button
              variant="destructive"
              onClick={handleReject}
              disabled={rejectMutation.isPending}
            >
              {rejectMutation.isPending ? 'جاري الرفض...' : 'رفض الطلب'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Add Pool Dialog */}
      <Dialog open={poolDialogOpen} onOpenChange={setPoolDialogOpen}>
        <DialogContent className="sm:max-w-[560px]" dir="rtl">
          <DialogHeader>
            <DialogTitle>إضافة قنوات Green API للمجمع</DialogTitle>
            <DialogDescription>
              أضف قناة واحدة عبر الحقول أدناه أو الصق عدة قنوات (سطر لكل قناة: instanceId,token,apiUrl,notes)
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="poolSingleId">Instance ID (اختياري)</Label>
                <Input
                  id="poolSingleId"
                  placeholder="7105123456"
                  value={singleInstanceId}
                  onChange={(e) => setSingleInstanceId(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="poolSingleToken">API Token (اختياري)</Label>
                <Input
                  id="poolSingleToken"
                  placeholder="token..."
                  value={singleToken}
                  onChange={(e) => setSingleToken(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="poolSingleUrl">API URL</Label>
                <Input
                  id="poolSingleUrl"
                  value={singleApiUrl}
                  onChange={(e) => setSingleApiUrl(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="poolSingleNotes">ملاحظات</Label>
                <Input
                  id="poolSingleNotes"
                  placeholder="مثال: دفعة ديسمبر"
                  value={singleNotes}
                  onChange={(e) => setSingleNotes(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="poolBulkLines">إضافة متعددة (Bulk — سطر لكل قناة)</Label>
              <Textarea
                id="poolBulkLines"
                rows={5}
                dir="ltr"
                placeholder={"7105000001,token1,https://api.green-api.com,batch-1\n7105000002,token2"}
                value={bulkLines}
                onChange={(e) => setBulkLines(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPoolDialogOpen(false)}>
              إلغاء
            </Button>
            <Button onClick={handleAddBulkPool} disabled={addBulkPoolMutation.isPending}>
              {addBulkPoolMutation.isPending ? 'جاري الإضافة...' : 'حفظ في المجمع'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
