import type {
  AuthorizedEvidencePayload,
  DemoLedgerStage,
  InboxEntrySummary,
  InboxHandoffDetail,
  ProjectSummary,
  PublicTimelineEvent,
  TaskSummary,
} from '../types/hub';

export interface DemoDataset {
  projects: ProjectSummary[];
  tasksByProject: Record<string, TaskSummary[]>;
  timelineByTaskKey: Record<string, PublicTimelineEvent[]>;
  inboxByProjectAndMember: Record<string, InboxEntrySummary[]>;
  handoffDetailsByKey: Record<string, InboxHandoffDetail>;
  evidenceContentByKey: Record<string, AuthorizedEvidencePayload>;
}

const LEDGER_V1_SHA =
  '4d043f58825d98c77b717ff8332f73d63eb828c8b4bcb51d9fc4e2f9b5c6abf1';

export function buildDemoDataset(ledgerStage: DemoLedgerStage): DemoDataset {
  const isLedgerCompleted = ledgerStage === 'completed';

  const projects: ProjectSummary[] = [
    {
      projectId: 'ledger-demo',
      title: '核账示例',
      description: '日常模式下的小额账目复核与版本核对演示项目。',
      workspaceLabel: 'C:\\Example\\Ledger',
      tags: ['财务核账', '日常验收'],
      taskCount: 2,
      activeMembers: ['codex', 'antigravity'],
      updatedAt: isLedgerCompleted ? '2026-11-26 22:52' : '2026-11-26 22:48',
    },
    {
      projectId: 'weekly-report',
      title: '周报汇总示例',
      description: '用于验证跨项目切换时历史、正文与收件箱完全隔离的独立项目。',
      workspaceLabel: 'C:\\Example\\weekly-report-demo',
      tags: ['文档整理', '团队汇报'],
      taskCount: 1,
      activeMembers: ['deepseek', 'codex'],
      updatedAt: '2026-11-26 21:30',
    },
    {
      projectId: 'empty-sandbox',
      title: '新建空项目',
      description: '尚未创建协作事项的新项目，用于验证空项目状态反馈。',
      workspaceLabel: 'C:\\Example\\empty-sandbox',
      tags: ['实验沙盒'],
      taskCount: 0,
      activeMembers: [],
      updatedAt: '2026-11-26 20:00',
    },
  ];

  const ledgerCheckTask: TaskSummary = {
    projectId: 'ledger-demo',
    taskId: 'check-totals',
    title: '核对两笔金额',
    goal: '核对原表 ledger-v1.csv 中的两笔账目金额（12 与 18），确认笔数与合计后回给Codex。',
    capturedGoals: [],
    supportsGoalCapture: true,
    mode: 'daily',
    status: isLedgerCompleted ? 'completed' : 'queued',
    initiator: 'codex',
    currentOwner: isLedgerCompleted ? 'codex' : 'antigravity',
    resultRecipient: 'codex',
    participants: ['codex', 'antigravity'],
    currentVersion: 'v1',
    allowedActions: [
      'refresh',
      'open_inbox',
      'send_group_message',
      'capture_goal',
      'start_workflow',
    ],
    updatedAt: isLedgerCompleted ? '2026-11-26 22:52' : '2026-11-26 22:48',
    latestOutcome: isLedgerCompleted
      ? '共 2 笔，合计 30（已回给Codex）'
      : undefined,
  };

  const reimburseTask: TaskSummary = {
    projectId: 'ledger-demo',
    taskId: 'check-reimburse-v2',
    title: '复核四月报销清单',
    goal: '按最新 v2 输入核对 12 与 19 两笔报销金额，确认新合计 31；旧版 v1 意见仅保留在历史中。',
    capturedGoals: [],
    supportsGoalCapture: true,
    mode: 'daily',
    status: 'queued',
    initiator: 'codex',
    currentOwner: 'antigravity',
    resultRecipient: 'codex',
    participants: ['codex', 'antigravity'],
    currentVersion: 'v2',
    allowedActions: [
      'refresh',
      'open_inbox',
      'send_group_message',
      'capture_goal',
      'start_workflow',
    ],
    updatedAt: '2026-11-26 22:40',
    versionBanner:
      '输入已更新至 v2（12 与 19）；旧版 v1（合计 30）的迟到意见已被标记取代，不会放行当前结论。',
  };

  const weeklyTask: TaskSummary = {
    projectId: 'weekly-report',
    taskId: 'draft-weekly',
    title: '整理本周实验摘要',
    goal: 'DeepSeek整理本周三条试点结果，交由Codex检查表述完整性后输出周报。',
    capturedGoals: [],
    supportsGoalCapture: true,
    mode: 'daily',
    status: 'queued',
    initiator: 'deepseek',
    currentOwner: 'codex',
    resultRecipient: 'deepseek',
    participants: ['deepseek', 'codex'],
    currentVersion: 'v1',
    allowedActions: [
      'refresh',
      'open_inbox',
      'send_group_message',
      'capture_goal',
      'start_workflow',
    ],
    updatedAt: '2026-11-26 21:30',
  };

  const checkTotalsTimeline: PublicTimelineEvent[] = [
    {
      eventId: 'event-01',
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      handoffId: 'handoff-01',
      eventType: 'handoff',
      sender: 'codex',
      recipient: 'antigravity',
      summary: 'Antigravity，帮我核一下这两笔金额。',
      status: isLedgerCompleted ? 'completed' : 'queued',
      inputVersion: 'v1',
      createdAt: '22:48:10',
    },
    {
      eventId: 'event-01-ack',
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      eventType: 'message',
      sender: 'antigravity',
      recipient: 'codex',
      summary: '收到，我马上读取原始 ledger-v1.csv 逐笔核对。',
      status: 'info',
      createdAt: '22:48:12',
    },
  ];

  if (!isLedgerCompleted) {
    checkTotalsTimeline.push({
      eventId: 'event-01-working',
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      eventType: 'status',
      activityPhase: 'working',
      activityDetail: '正在读取 ledger-v1.csv（版本 v1）并逐行复算金额',
      sender: 'antigravity',
      summary: 'Antigravity正在工作',
      status: 'claimed',
      inputVersion: 'v1',
      createdAt: '22:48:14',
    });
  } else {
    checkTotalsTimeline.push(
      {
        eventId: 'event-01-done',
        projectId: 'ledger-demo',
        taskId: 'check-totals',
        eventType: 'status',
        activityPhase: 'done',
        activityDetail: '原表 2 笔核验通过，结果已回传Codex',
        sender: 'antigravity',
        summary: 'Antigravity工作完毕',
        status: 'completed',
        inputVersion: 'v1',
        createdAt: '22:52:03',
      },
      {
        eventId: 'event-02',
        projectId: 'ledger-demo',
        taskId: 'check-totals',
        handoffId: 'handoff-01',
        eventType: 'receipt',
        sender: 'antigravity',
        recipient: 'codex',
        deliverTo: 'user',
        summary: '我逐笔看过了，12 和 18，一共两笔，合计 30。',
        status: 'completed',
        inputVersion: 'v1',
        createdAt: '22:52:04',
        collapsibleNote:
          '复核依据：通过后端授权入口读取 ledger-v1.csv（版本 v1，SHA-256 前缀 4d043f58）。逐笔核对结果为第 1 笔 12、第 2 笔 18，共 2 笔，合计 30；结果已回传发起人Codex。',
      },
      {
        eventId: 'event-03-reviewing',
        projectId: 'ledger-demo',
        taskId: 'check-totals',
        eventType: 'status',
        activityPhase: 'reviewing',
        activityDetail: '正在对照原表摘要确认最终交付记录',
        sender: 'codex',
        summary: 'Codex正在验收',
        status: 'completed',
        inputVersion: 'v1',
        createdAt: '22:52:09',
      },
    );
  }

  const reimburseTimeline: PublicTimelineEvent[] = [
    {
      eventId: 'event-r1',
      projectId: 'ledger-demo',
      taskId: 'check-reimburse-v2',
      handoffId: 'handoff-02',
      eventType: 'handoff',
      sender: 'codex',
      recipient: 'antigravity',
      summary:
        '报销表已换成 v2（金额改成 12 和 19），请按新版重新核一下。说明补充如下：\n1. 差旅费 12 对应出差车票明细，已在 v2 中修正税率列；\n2. 餐饮费由原先误录的 18 更正为 19，请以 v2 快照为准独立计算笔数与总额；\n3. 旧版 v1 的 30 结论已被系统标记取代，复核说明里无需再引用旧版数据，如发现纸质票据扫描件暂不可用请先标注待补传。',
      status: 'queued',
      inputVersion: 'v2',
      createdAt: '22:36:12',
    },
    {
      eventId: 'event-r2',
      projectId: 'ledger-demo',
      taskId: 'check-reimburse-v2',
      eventType: 'message',
      sender: 'codex',
      summary:
        '附一段导入日志备查：[INFO] note="ask @Antigravity later" skipped during csv normalize。',
      status: 'info',
      createdAt: '22:38:05',
      containsLiteralAt: true,
    },
    {
      eventId: 'event-r3',
      projectId: 'ledger-demo',
      taskId: 'check-reimburse-v2',
      handoffId: 'handoff-02-v1',
      eventType: 'receipt',
      sender: 'antigravity',
      recipient: 'codex',
      deliverTo: 'codex',
      summary: '按之前那份 v1 看完是 30——不过刚看到已经换 v2 了，这条旧结论仅留档。',
      status: 'superseded',
      inputVersion: 'v1',
      createdAt: '22:40:21',
      isSupersededVersion: true,
      collapsibleNote:
        '该回执对应已取代的 v1 输入，系统已拦截放行。当前有效版本为 v2，等待基于 v2 的独立核验结论。',
    },
  ];

  const weeklyTimeline: PublicTimelineEvent[] = [
    {
      eventId: 'event-w1',
      projectId: 'weekly-report',
      taskId: 'draft-weekly',
      handoffId: 'handoff-w1',
      eventType: 'handoff',
      sender: 'deepseek',
      recipient: 'codex',
      summary: 'Codex，本周三条试点记录我整理好了，麻烦帮我看下措辞有没有遗漏。',
      status: 'queued',
      inputVersion: 'v1',
      createdAt: '21:30:00',
    },
    {
      eventId: 'event-w2-status',
      projectId: 'weekly-report',
      taskId: 'draft-weekly',
      eventType: 'status',
      activityPhase: 'reviewing',
      activityDetail: '正在核对三条试点时间线与术语一致性',
      sender: 'codex',
      summary: 'Codex正在验收',
      status: 'claimed',
      inputVersion: 'v1',
      createdAt: '21:31:05',
    },
  ];

  const catLedgerInbox: InboxEntrySummary[] = [
    {
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      taskTitle: '核对两笔金额',
      handoffId: 'handoff-01',
      sender: 'codex',
      recipient: 'antigravity',
      sequence: 1,
      kind: 'assignment',
      status: isLedgerCompleted ? 'completed' : 'queued',
      inputVersion: 'v1',
      createdAt: '22:48:10',
      evidenceCount: 1,
      hasAccess: true,
    },
    {
      projectId: 'ledger-demo',
      taskId: 'check-reimburse-v2',
      taskTitle: '复核四月报销清单',
      handoffId: 'handoff-02',
      sender: 'codex',
      recipient: 'antigravity',
      sequence: 2,
      kind: 'assignment',
      status: 'queued',
      inputVersion: 'v2',
      createdAt: '22:36:12',
      evidenceCount: 2,
      hasAccess: true,
    },
  ];

  const codexLedgerInbox: InboxEntrySummary[] = isLedgerCompleted
    ? [
        {
          projectId: 'ledger-demo',
          taskId: 'check-totals',
          taskTitle: '核对两笔金额',
          handoffId: 'handoff-01-reply',
          sender: 'antigravity',
          recipient: 'codex',
          sequence: 1,
          kind: 'notice',
          status: 'completed',
          inputVersion: 'v1',
          createdAt: '22:52:04',
          evidenceCount: 1,
          hasAccess: true,
        },
      ]
    : [];

  const codexWeeklyInbox: InboxEntrySummary[] = [
    {
      projectId: 'weekly-report',
      taskId: 'draft-weekly',
      taskTitle: '整理本周实验摘要',
      handoffId: 'handoff-w1',
      sender: 'deepseek',
      recipient: 'codex',
      sequence: 1,
      kind: 'assignment',
      status: 'queued',
      inputVersion: 'v1',
      createdAt: '21:30:00',
      evidenceCount: 1,
      hasAccess: true,
    },
  ];

  const handoffDetailsByKey: Record<string, InboxHandoffDetail> = {
    'ledger-demo::antigravity::handoff-01': {
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      handoffId: 'handoff-01',
      sender: 'codex',
      recipient: 'antigravity',
      sequence: 1,
      kind: 'assignment',
      body: '请逐笔核对原表，回复笔数和合计。读取原文件 ledger-v1.csv（版本 v1），不要引用群聊转述；核对完成后直接把结论回给Codex。',
      inputVersion: 'v1',
      status: isLedgerCompleted ? 'completed' : 'queued',
      createdAt: '22:48:10',
      evidence: [
        {
          id: 'ledger-v1',
          name: 'ledger-v1.csv',
          mimeType: 'text/csv',
          sha256: LEDGER_V1_SHA,
          version: 'v1',
          summary: '逐笔核对第 1 笔 12、第 2 笔 18，共 2 笔，合计 30。',
          accessStatus: 'authorized',
          authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/ledger-v1',
        },
      ],
      receipt: isLedgerCompleted
        ? {
            body: '我逐笔看过了，12 和 18，一共两笔，合计 30。',
            deliverTo: 'user',
            submittedAt: '22:52:04',
            verifiedVersion: 'v1',
          }
        : undefined,
    },
    'ledger-demo::antigravity::handoff-02': {
      projectId: 'ledger-demo',
      taskId: 'check-reimburse-v2',
      handoffId: 'handoff-02',
      sender: 'codex',
      recipient: 'antigravity',
      sequence: 2,
      kind: 'assignment',
      body: '请按 v2 版四月报销清单核对两笔金额（12 与 19），确认笔数与合计 31。旧版 v1 已作废；附件中的纸质票据扫描件目前尚未同步授权，可先依据 CSV 复核。',
      inputVersion: 'v2',
      status: 'queued',
      createdAt: '22:36:12',
      evidence: [
        {
          id: 'reimburse-v2',
          name: 'reimburse-v2.csv',
          mimeType: 'text/csv',
          sha256: '1'.repeat(64),
          version: 'v2',
          summary: '按 v2 金额 12 与 19 核对，共 2 笔，合计 31。',
          accessStatus: 'authorized',
          authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/reimburse-v2',
        },
        {
          id: 'receipt-scan-04',
          name: 'receipt-scan-04.pdf',
          mimeType: 'application/pdf',
          version: 'v2',
          summary: '纸质票据扫描件，用于核对差旅与餐饮票据是否支持 v2 的 12 与 19。',
          accessStatus: 'unavailable',
          unavailableReason:
            '证据暂不可用：该附件尚未由后端 Hub 授予只读访问路径，或原文件已被移动。',
          authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/receipt-scan-04',
        },
      ],
    },
    'ledger-demo::codex::handoff-01-reply': {
      projectId: 'ledger-demo',
      taskId: 'check-totals',
      handoffId: 'handoff-01-reply',
      sender: 'antigravity',
      recipient: 'codex',
      sequence: 1,
      kind: 'notice',
      body: 'Antigravity已完成 handoff-01 的独立核账回执：ledger-v1.csv 共 2 笔（12、18），合计 30。供Codex留档查收。',
      inputVersion: 'v1',
      status: 'completed',
      createdAt: '22:52:04',
      evidence: [
        {
          id: 'ledger-v1',
          name: 'ledger-v1.csv',
          mimeType: 'text/csv',
          sha256: LEDGER_V1_SHA,
          version: 'v1',
          summary: '核对第 1 笔 12、第 2 笔 18，共 2 笔，合计 30，回执已交回Codex。',
          accessStatus: 'authorized',
          authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/ledger-v1',
        },
      ],
    },
    'weekly-report::codex::handoff-w1': {
      projectId: 'weekly-report',
      taskId: 'draft-weekly',
      handoffId: 'handoff-w1',
      sender: 'deepseek',
      recipient: 'codex',
      sequence: 1,
      kind: 'assignment',
      body: '请审阅 weekly-notes-v1.md 中的三条试点记录，核对时间线表述是否准确，确认后直接回复我定稿。',
      inputVersion: 'v1',
      status: 'queued',
      createdAt: '21:30:00',
      evidence: [
        {
          id: 'weekly-notes-v1',
          name: 'weekly-notes-v1.md',
          mimeType: 'text/markdown',
          sha256: '2'.repeat(64),
          version: 'v1',
          summary: '支撑三条试点记录的时间线与术语一致性结论。',
          accessStatus: 'authorized',
          authorizedEndpoint: '/api/v1/projects/weekly-report/evidence/weekly-notes-v1',
        },
      ],
    },
  };

  const evidenceContentByKey: Record<string, AuthorizedEvidencePayload> = {
    'ledger-demo::ledger-v1': {
      id: 'ledger-v1',
      projectId: 'ledger-demo',
      name: 'ledger-v1.csv',
      mimeType: 'text/csv',
      sha256: LEDGER_V1_SHA,
      authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/ledger-v1',
      contentPreview: 'amount\n12\n18',
      lineCount: 3,
      fetchedAt: '2026-11-26 22:48:15',
      note: '样例模式：已通过适配层模拟后端授权只读入口返回原始文件快照。',
    },
    'ledger-demo::reimburse-v2': {
      id: 'reimburse-v2',
      projectId: 'ledger-demo',
      name: 'reimburse-v2.csv',
      mimeType: 'text/csv',
      sha256: '1'.repeat(64),
      authorizedEndpoint: '/api/v1/projects/ledger-demo/evidence/reimburse-v2',
      contentPreview: 'item,amount\ntravel,12\nmeal,19',
      lineCount: 3,
      fetchedAt: '2026-11-26 22:36:18',
      note: '样例模式：v2 版输入文件，正确合计为 31。',
    },
    'weekly-report::weekly-notes-v1': {
      id: 'weekly-notes-v1',
      projectId: 'weekly-report',
      name: 'weekly-notes-v1.md',
      mimeType: 'text/markdown',
      sha256: '2'.repeat(64),
      authorizedEndpoint: '/api/v1/projects/weekly-report/evidence/weekly-notes-v1',
      contentPreview:
        '# 本周试点摘要\n\n1. 三位助手本地接入状态已登记。\n2. 最小 SQLite 收件箱完成 10 次重发去重回放。\n3. 核账示例前端联调通过。',
      lineCount: 5,
      fetchedAt: '2026-11-26 21:30:10',
      note: '样例模式：属于「周报汇总示例」项目的独立产物，与「核账示例」完全隔离。',
    },
  };

  return {
    projects,
    tasksByProject: {
      'ledger-demo': [ledgerCheckTask, reimburseTask],
      'weekly-report': [weeklyTask],
      'empty-sandbox': [],
    },
    timelineByTaskKey: {
      'ledger-demo::check-totals': checkTotalsTimeline,
      'ledger-demo::check-reimburse-v2': reimburseTimeline,
      'weekly-report::draft-weekly': weeklyTimeline,
    },
    inboxByProjectAndMember: {
      'ledger-demo::antigravity': catLedgerInbox,
      'ledger-demo::codex': codexLedgerInbox,
      'ledger-demo::deepseek': [],
      'weekly-report::codex': codexWeeklyInbox,
      'weekly-report::antigravity': [],
      'weekly-report::deepseek': [],
      'empty-sandbox::codex': [],
      'empty-sandbox::antigravity': [],
      'empty-sandbox::deepseek': [],
    },
    handoffDetailsByKey,
    evidenceContentByKey,
  };
}
