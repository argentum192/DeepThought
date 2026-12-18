import { assertQuestion, digest } from '../domain/evidence.js';
import { allowsPoints } from '../domain/task-spec.js';
import {
  disputedPoints,
  MAX_PRECEDENT_NOTE,
  MAX_PRECEDENTS,
  selectPrecedents,
} from '../domain/precedents.js';

function isDecisionFormatError(error) {
  if (!error || error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  const message = String(error.message || '');
  if (/HTTP\s*\d{3}/i.test(message)) return false;
  return /(?:JSON\s*无效|判分结构异常|未完整返回|缺少有效|缺少答题区|未知分数档|概率结构异常)/.test(
    message,
  );
}

export class WorkflowEngine {
  constructor({
    task,
    site,
    journal,
    providers,
    policy,
    loadCredential,
    resolveBackend,
    resolveTask = null,
    onLockChange = () => {},
    providerId = 'unknown',
    emit = () => {},
  }) {
    Object.assign(this, {
      task,
      site,
      journal,
      providers,
      policy,
      loadCredential,
      resolveBackend,
      resolveTask,
      onLockChange,
      providerId,
      emit,
    });
    this.running = false;
    this.pending = null;
    this.heartbeat = null;
    this.tab = null;
    this.owner = null;
    this.stats = { submitted: 0, reviewed: 0, human: 0, carbon: 0, reported: 0, totalMs: 0 };
  }
  event(state, extra = {}) {
    this.state = state;
    this.emit({ state, stats: { ...this.stats }, ...extra });
  }
  async record(record) {
    await this.journal.upsert(record);
  }
  async stop(reason = 'manual') {
    if (!this.running) return;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    if (this.stopReason) {
      this.controller?.abort();
      this.pending?.reject(new DOMException('已暂停', 'AbortError'));
      this.pending = null;
      return;
    }
    this.stopReason = reason;
    this.event('stopping', { message: '正在暂停；已发出的提交不会撤回，请等待状态确认。' });
    this.controller?.abort();
    this.pending?.reject(new DOMException('已暂停', 'AbortError'));
    this.pending = null;
    if (this.tab && this.owner) await this.site.release(this.tab, this.owner).catch(() => {});
  }
  resolveHuman(score, note = null, recordId = this.pending?.recordId) {
    if (!this.pending || recordId !== this.pending.recordId || !allowsPoints(this.task, score))
      return false;
    if (
      note !== null &&
      (this.settings.precedentMode === 'off' ||
        typeof note !== 'string' ||
        !note.trim() ||
        note.trim().length > MAX_PRECEDENT_NOTE)
    )
      return false;
    const p = this.pending;
    this.pending = null;
    p.resolve({ score, note: note?.trim() || null });
    return true;
  }
  async start(settings, { preview = false, compare = false } = {}) {
    if (this.running) return;
    if (this.resolveTask) this.task = this.resolveTask();
    if (compare && !preview) throw new Error('强制双模型对照仅用于不提交的单份试判');
    compare ||= preview && settings.mode !== 'FAST' && settings.compareOnPreview === true;
    if (
      !['AUTO', 'MANUAL', 'FAST'].includes(settings.mode) ||
      settings.question?.replaceAll('（', '(').replaceAll('）', ')').replace(/\s/g, '') !==
        this.task.question ||
      !settings.question?.trim() ||
      !settings.rubric?.trim() ||
      ![settings.threshold, settings.reviewThreshold].every(
        (n) => Number.isFinite(n) && n >= 0.5 && n <= 0.99,
      ) ||
      !Number.isInteger(settings.limit) ||
      settings.limit < 0
    )
      throw new Error('请检查题号、评分细则、阈值和份数上限');
    this.site.assertTask(this.task);
    this.stats = { submitted: 0, reviewed: 0, human: 0, carbon: 0, reported: 0, totalMs: 0 };
    this.running = true;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.tab = null;
    this.heartbeat = null;
    this.owner = crypto.randomUUID();
    this.settings = Object.freeze(structuredClone(settings));
    this.stopReason = null;
    const precedents = [];
    let precedentCount = 0;
    let completed = 0;
    try {
      this.event('connecting', { message: '正在检查阅卷页…' });
      const requiredStages =
        this.settings.mode === 'FAST' && !compare ? ['decision'] : ['decision', 'review', 'carbon'];
      const {
        providers,
        providerId,
        stageProviders = null,
        loadCredential,
        policy = this.policy,
      } = this.resolveBackend ? this.resolveBackend(this.task, { stages: requiredStages }) : this;
      const credential = await loadCredential(requiredStages);
      const credentialFor = (stage) =>
        credential && typeof credential === 'object' ? credential[stage] : credential;
      const modelIds = Object.fromEntries(
        Object.entries(providers).map(([stage, model]) => [stage, model.id]),
      );
      const rubricHash = await digest(this.settings.rubric);
      this.tab = await this.site.currentTab();
      await this.site.claim(this.tab, this.owner);
      await this.onLockChange?.(this.tab.id, this.owner);
      this.heartbeat = setInterval(() => {
        if (!this.running || signal.aborted) return;
        this.site.claim(this.tab, this.owner).catch(() => this.stop('connection'));
      }, 20000);
      while (!signal.aborted) {
        const started = performance.now();
        await this.site.currentTab(this.tab.id);
        signal.throwIfAborted();
        this.event('capturing', { message: '读取当前答案…' });
        const item = await this.site.captureEvidence(this.tab, this.settings, signal);
        const snap = item.snapshot;
        assertQuestion(snap, this.settings);
        if (!preview) {
          if (!snap.autoKnown) throw new Error('无法识别网页自动提交开关，请检查连接诊断');
          if (snap.autoSubmit) throw new Error('请先关闭网页“自动提交”，由扩展统一提交');
          if (snap.value !== '') throw new Error('分数框已有内容，请先处理现有分数');
          await this.journal.assertUnprocessed(snap.identity);
        }
        this.event('decision', { item, message: '快判模型判分中…' });
        let d = null,
          decisionError = '';
        try {
          d = await providers.decision.grade(
            item.image,
            this.settings,
            credentialFor('decision'),
            signal,
          );
        } catch (e) {
          if (signal.aborted) throw e;
          if (this.settings.mode !== 'AUTO' && isDecisionFormatError(e)) {
            decisionError = e.message;
            d = {
              score: null,
              confidence: null,
              pointMarks: null,
              elapsedMs: 0,
              error: decisionError,
            };
          } else {
            throw e;
          }
        }
        signal.throwIfAborted();
        let r = null,
          reviewError = '';
        const routing = decisionError
          ? {
              required: false,
              fastHuman: this.settings.mode === 'FAST',
              code: 'decision_error',
              reason: `快判结果解析失败（${decisionError}）`,
            }
          : policy.reviewRoute(d, this.settings, { compare });
        if (routing.required) {
          this.stats.reviewed++;
          this.event('reviewing', {
            item,
            decision: d,
            routing,
            message: `${routing.reason}；独立复核中…`,
          });
          try {
            r = await providers.review.grade(
              item.image,
              this.settings,
              credentialFor('review'),
              signal,
            );
          } catch (e) {
            if (signal.aborted) throw e;
            reviewError = e.message;
          }
          signal.throwIfAborted();
        }
        let outcome = decisionError
          ? {
              automatic: false,
              score: null,
              route: 'human',
              reason: `快判结果异常，已转人工定分：${decisionError}`,
            }
          : policy.reconcile(d, r, this.settings, { compare });
        if (reviewError)
          outcome = { automatic: false, score: null, route: 'human', reason: reviewError };
        let c = null,
          carbonError = '';
        if (
          !decisionError &&
          !outcome.automatic &&
          this.settings.mode !== 'FAST' &&
          (this.settings.mode === 'AUTO' || precedents.length)
        ) {
          const references = selectPrecedents(
            precedents,
            disputedPoints(this.task, d, r),
            this.settings.precedentImageLimit,
          );
          this.stats.carbon++;
          this.event('carbon', {
            item,
            decision: d,
            review: r,
            routing,
            message: references.length
              ? `终审正在比对本题的 ${references.length} 条判例…`
              : '独立终审中…',
          });
          try {
            c = await providers.carbon.grade(
              item.image,
              this.settings,
              credentialFor('carbon'),
              signal,
              references,
            );
          } catch (e) {
            if (signal.aborted) throw e;
            carbonError = e.message;
          }
          signal.throwIfAborted();
          if (this.settings.mode === 'AUTO') {
            outcome = policy.resolveFinal(c, this.settings, item, { error: carbonError });
          } else {
            outcome = policy.resolvePrecedent(c, this.settings, references, carbonError);
          }
        }
        await this.site.currentTab(this.tab.id);
        const latest = await this.site.snapshot(this.tab);
        assertQuestion(latest, this.settings);
        if (latest.identity !== snap.identity)
          throw new Error('模型调用期间答卷已变化，旧结果已丢弃');
        const record = this.journal.createRecord({
          task: this.task,
          settings: this.settings,
          rubricHash,
          snapshot: snap,
          item,
          decision: d,
          review: r,
          carbon: c,
          outcome,
          routing,
          decisionError,
          reviewError,
          carbonError,
          providerId,
          ...(stageProviders && { stageProviders }),
          modelIds,
        });
        const outcomeMessage = routing.fastHuman
          ? `${routing.reason}；${outcome.reason}`
          : outcome.reason;
        this.event('result', {
          item,
          decision: d,
          review: r,
          carbon: c,
          outcome,
          routing,
          ...(decisionError && { decisionError }),
          message: outcomeMessage,
        });
        if (preview) {
          record.status = 'preview';
          await this.record(record);
          this.event('preview', { message: `试判完成：${outcomeMessage}。未填分或提交。` });
          break;
        }
        if (outcome.reportProblem) {
          this.event('verifying', { message: '核对裁缺证据并准备上报问题卷…' });
          await this.site.currentTab(this.tab.id);
          signal.throwIfAborted();
          const fresh = await this.site.captureEvidence(this.tab, this.settings, signal);
          if (
            !fresh.captureComplete ||
            fresh.snapshot.identity !== snap.identity ||
            fresh.hash !== item.hash
          )
            throw new Error('上报前答卷或图像变化，已停止');
          const reportPayload = {
            owner: this.owner,
            identity: snap.identity,
            fieldId: snap.fieldId,
            question: snap.question,
            reason: '图像不完整',
            confidence: c.problemConfidence,
          };
          record.status = 'report_preparing';
          await this.record(record);
          signal.throwIfAborted();
          await this.site.prepareProblem(this.tab, reportPayload);
          signal.throwIfAborted();
          // Persist before the irreversible confirmation; never retry an ambiguous report.
          record.status = 'report_intent';
          await this.record(record);
          await this.site.currentTab(this.tab.id);
          signal.throwIfAborted();
          await this.site.confirmProblem(this.tab, reportPayload);
          record.status = 'report_clicked';
          await this.record(record);
          signal.throwIfAborted();
          this.event('waiting', { message: '已确认上报问题卷，等待网页换卷…' });
          await this.site.waitNext(this.tab, { owner: this.owner, identity: snap.identity });
          record.status = 'reported';
          record.metrics.totalMs = Math.round(performance.now() - started);
          await this.record(record);
          this.stats.reported++;
          completed++;
          if (signal.aborted) throw new DOMException('已暂停', 'AbortError');
          this.event('reported', {
            record,
            message: '已作为“图像不完整”问题卷上报组长，下一份已就绪',
          });
          if (this.settings.limit && completed >= this.settings.limit) {
            this.event('complete', {
              message: `本轮已处理 ${completed} 份（含问题卷），达到上限。`,
            });
            break;
          }
          continue;
        }
        if (!outcome.automatic && this.settings.mode === 'AUTO') {
          record.status = 'unresolved';
          await this.record(record);
          this.event('error', { record, message: outcome.reason });
          break;
        }
        let teacherNote = null;
        if (!outcome.automatic) {
          this.stats.human++;
          record.status = 'review';
          await this.record(record);
          signal.throwIfAborted();
          const human = new Promise((resolve, reject) => {
            this.pending = { recordId: record.id, resolve, reject };
          });
          this.event('human', {
            item,
            decision: d,
            review: r,
            carbon: c,
            outcome,
            ...(decisionError && { decisionError }),
            humanRecordId: record.id,
            message: outcomeMessage,
          });
          const choice = await human;
          record.score = choice.score;
          teacherNote = choice.note;
          record.route = 'human';
          record.resolution = '教师人工定分';
          signal.throwIfAborted();
        }
        // Reacquire pixels before committing; reused canvas/unchanged image URLs cannot sneak past identity checks.
        this.event('verifying', { message: '核对当前答卷并提交…' });
        await this.site.currentTab(this.tab.id);
        signal.throwIfAborted();
        const fresh = await this.site.captureEvidence(this.tab, this.settings, signal);
        if (fresh.snapshot.identity !== snap.identity || fresh.hash !== item.hash)
          throw new Error('当前答卷图像与判分证据不同，已停止');
        record.status = 'submit_intent';
        await this.record(record);
        signal.throwIfAborted();
        await this.site.currentTab(this.tab.id);
        signal.throwIfAborted();
        const commitStart = performance.now();
        await this.site.commit(this.tab, {
          owner: this.owner,
          identity: snap.identity,
          fieldId: snap.fieldId,
          question: snap.question,
          score: record.score,
        });
        record.status = 'clicked';
        record.metrics.commitMs = Math.round(performance.now() - commitStart);
        await this.record(record);
        signal.throwIfAborted();
        this.event('waiting', { message: '已点击提交，等待网页换卷…' });
        const waitStart = performance.now();
        await this.site.waitNext(this.tab, { owner: this.owner, identity: snap.identity });
        record.metrics.nextMs = Math.round(performance.now() - waitStart);
        record.metrics.totalMs = Math.round(performance.now() - started);
        record.status = 'submitted';
        if (teacherNote) record.precedent = { id: 'P' + (precedentCount + 1), note: teacherNote };
        await this.record(record);
        if (record.precedent) precedentCount++;
        if (record.precedent && (this.settings.precedentMode ?? 'review') === 'review') {
          precedents.push({
            ...record.precedent,
            recordId: record.id,
            score: record.score,
            image: this.settings.precedentImageLimit === 0 ? undefined : item.image,
            points: disputedPoints(this.task, d, r),
          });
          if (precedents.length > MAX_PRECEDENTS) precedents.shift();
        }
        this.stats.submitted++;
        this.stats.totalMs += record.metrics.totalMs;
        completed++;
        if (signal.aborted) throw new DOMException('已暂停', 'AbortError');
        this.event('submitted', {
          record,
          precedentCount,
          message: `已提交 ${record.score} 分，下一份已就绪`,
        });
        if (this.settings.limit && completed >= this.settings.limit) {
          this.event('complete', { message: `本轮已完成 ${completed} 份，达到设置上限。` });
          break;
        }
      }
    } catch (e) {
      this.event(signal.aborted ? 'paused' : 'error', {
        message: signal.aborted
          ? '已暂停。若刚才已发出提交，请以网页状态为准。'
          : e.name === 'TimeoutError'
            ? '模型请求超时，已停止；本次未自动提交。'
            : e.message,
      });
    } finally {
      if (this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
      this.pending = null;
      if (this.tab && this.owner) {
        await this.site.cancelProblem(this.tab, this.owner).catch(() => {});
        await this.site.release(this.tab, this.owner).catch(() => {});
      }
      await Promise.resolve(this.onLockChange?.(this.tab?.id, null)).catch(() => {});
      const autoStopped =
        !preview &&
        this.settings.mode === 'AUTO' &&
        (this.state === 'error' || (signal.aborted && this.stopReason !== 'manual'));
      this.running = false;
      this.emit({ state: this.state, idle: true, autoStopped, stats: { ...this.stats } });
    }
  }
}
