import { comparePoints } from '../domain/point-comparison.js';
import { precedentExplanation } from '../domain/precedents.js';
import {
  parseProbabilities,
  buildPointBreakdown,
  collectQualityFlags,
  summarizeDeduction,
  buildFastPassSummary,
} from '../domain/grading-summary.js';

export const stageIds = {
  decision: 'stageDecision',
  review: 'stageReview',
  carbon: 'stageCarbon',
};

export function createEvidenceView({ document, $, text, getTask, formatScore, formatPercent }) {
  const dialog = $('imageDialog');
  let reviewRequested = false;
  let finalRequested = false;
  let appliedZoom = 1;
  let pointComparisonEnabled = true;
  let comparisonAvailable = false;
  let currentImage = '';

  function setStage(stage, state) {
    $(stageIds[stage]).setAttribute('data-stage-state', state);
  }

  $('openImage').onclick = () => {
    text(
      'zoomCaption',
      $('pointComparison').hidden
        ? ''
        : [$('pointSummary').textContent, $('pointNotes').textContent].filter(Boolean).join('\n'),
    );
    $('largeImage').src = $('preview').src;
    $('zoomLevel').value = String(appliedZoom);
    $('zoomLevel').onchange();
    if (!dialog.open) dialog.showModal();
    $('largeImage').parentElement.scrollTo(0, 0);
  };

  $('zoomLevel').onchange = () => {
    $('largeImage').style.width = Number($('zoomLevel').value) * 100 + '%';
  };

  $('closeImage').onclick = () => dialog.close();

  function resetEvidence() {
    reviewRequested = false;
    finalRequested = false;
    comparisonAvailable = false;
    currentImage = '';
    if (dialog.open) dialog.close();
    $('pointComparison').hidden = true;
    $('pointColCarbon').hidden = true;
    $('precedentDecision').hidden = true;
    $('qualityFlags').hidden = true;
    $('qualityFlags').replaceChildren();
    $('deductionTag').hidden = true;
    text('deductionTag', '');
    $('probDistribution').hidden = true;
    $('probBars').replaceChildren();
    $('evidence').hidden = true;
    $('emptyEvidence').hidden = false;
    $('largeImage').removeAttribute('src');
    $('preview').removeAttribute('src');
    text('decision', '等待判分');
    text('review', '等待路由');
    text('carbon', '等待路由');
    for (const stage of Object.keys(stageIds)) setStage(stage, 'idle');
    for (const id of ['reason', 'transcription', 'metrics']) text(id, '');
  }

  function renderQualityFlags(event) {
    const flags = collectQualityFlags(event);
    const box = $('qualityFlags');
    box.replaceChildren();
    box.hidden = !flags.length;
    for (const flag of flags) {
      const chip = document.createElement('span');
      chip.className = `quality-flag flag-${flag.tone}`;
      chip.textContent = flag.text;
      box.append(chip);
    }
  }

  function renderProbabilities(decision) {
    const probs = parseProbabilities(decision?.probabilities, getTask());
    const box = $('probDistribution');
    const bars = $('probBars');
    bars.replaceChildren();
    box.hidden = !probs.length;
    for (const item of probs) {
      const row = document.createElement('div');
      row.className = `prob-row${item.isTop ? ' is-top' : ''}${item.isReview ? ' is-review' : ''}`;
      const lbl = document.createElement('span');
      lbl.className = 'prob-lbl';
      lbl.textContent = item.label;
      const track = document.createElement('span');
      track.className = 'prob-track';
      const fill = document.createElement('span');
      fill.className = 'prob-fill';
      const pct = Math.max(0, Math.min(100, item.prob * 100));
      fill.style.width = `${pct.toFixed(1)}%`;
      track.append(fill);
      const val = document.createElement('span');
      val.className = 'prob-val';
      val.textContent = `${pct.toFixed(1)}%`;
      row.append(lbl, track, val);
      bars.append(row);
    }
  }

  function showPoints(decision, review, carbon, outcome) {
    const activeTask = getTask();
    if (!pointComparisonEnabled || !activeTask.scoringPoints.length) return;
    const breakdown = buildPointBreakdown({
      task: activeTask,
      decision,
      review,
      carbon,
      route: outcome?.route || '',
    });
    if (!breakdown.length) return;
    const hasCarbonMarks = breakdown.some((item) => item.carbonMark);
    $('pointColCarbon').hidden = !hasCarbonMarks;

    if (decision && review) {
      const { rows, summary } = comparePoints(activeTask.scoringPoints, decision, review);
      comparisonAvailable = rows.length > 0;
      $('pointComparison').hidden = !comparisonAvailable;
      text('pointSummary', summary);
      text(
        'pointNotes',
        rows
          .filter((row) => row.status === 'disputed')
          .flatMap(({ id, label }) =>
            [
              [decision, '快判'],
              [review, '复核'],
              [carbon, '终审'],
            ].flatMap(([model, stage]) =>
              model?.pointNotes?.[id] ? [`${label} · ${stage}：${model.pointNotes[id]}`] : [],
            ),
          )
          .join('\n'),
      );
    } else {
      comparisonAvailable = true;
      $('pointComparison').hidden = false;
      text(
        'pointSummary',
        buildFastPassSummary({ task: activeTask, decision, outcome, breakdown }),
      );
      text(
        'pointNotes',
        breakdown
          .filter((item) => item.note)
          .map((item) => `${item.label}：${item.note}`)
          .join('\n'),
      );
    }

    const labels = { earned: '得分', missed: '未得分', unknown: '待核对' };
    $('pointRows').replaceChildren(
      ...breakdown.map((item) => {
        const row = document.createElement('tr');
        row.className = item.status;
        const nameCell = document.createElement('td');
        nameCell.className = 'pt-name';
        nameCell.textContent = item.label;
        row.append(nameCell);
        const votes = hasCarbonMarks
          ? [
              item.decisionMark || 'unknown',
              item.reviewMark || 'unknown',
              item.carbonMark || 'unknown',
            ]
          : [item.decisionMark || 'unknown', item.reviewMark || 'unknown'];
        for (const vote of votes) {
          const cell = document.createElement('td');
          cell.className = `pt-vote pt-${vote}`;
          cell.textContent = labels[vote] || '—';
          row.append(cell);
        }
        return row;
      }),
    );
  }

  function evidence(item) {
    currentImage = item.image || '';
    $('emptyEvidence').hidden = true;
    $('evidence').hidden = false;
    $('preview').src = item.image;
    text('source', item.source || '答案原图');
    text('metrics', `取图 ${item.acquireMs} ms`);
  }

  function syncSettings({ defaultImageZoom, pointComparisonEnabled: enabled }) {
    appliedZoom = defaultImageZoom;
    pointComparisonEnabled = enabled;
    $('pointComparison').hidden = !pointComparisonEnabled || !comparisonAvailable;
  }

  function renderEvent(event) {
    const activeTask = getTask();
    const { state, item, decision, review, carbon, outcome, routing, record, idle } = event;
    if (state === 'capturing') resetEvidence();
    if (state === 'decision') setStage('decision', 'active');
    if (item) evidence(item);
    if (decision) {
      if (decision.error) {
        setStage('decision', 'error');
        text('decision', '快判结果无效');
      } else {
        setStage('decision', 'done');
        text(
          'decision',
          `${formatScore(decision.score)} · ${decision.confidenceKind === 'self' ? '自评' : '置信度'} ${formatPercent(decision.confidence)}`,
        );
        renderProbabilities(decision);
      }
    }
    if (decision || review || carbon || event.decisionError) {
      showPoints(decision, review, carbon, outcome);
      renderQualityFlags(event);
    }
    if (carbon?.precedent) {
      $('precedentDecision').hidden = false;
      text('precedentDecision', precedentExplanation(carbon.precedent));
    }
    if (review) {
      setStage('review', 'done');
      text('review', `${formatScore(review.score)} · 自评 ${formatPercent(review.confidence)}`);
    }
    if (carbon) {
      setStage('carbon', 'done');
      text(
        'carbon',
        `${formatScore(carbon.score)} · 自评 ${formatPercent(carbon.confidence)}${carbon.problemType === 'card_crop' ? ` · 上报把握 ${formatPercent(carbon.problemConfidence)}` : ''}`,
      );
    }
    if (decision?.confidenceKind === 'self' || review || carbon) {
      text(
        'transcription',
        [
          decision?.confidenceKind === 'self' &&
            `快判：${decision.transcription}\n${decision.reason}`,
          review && `独立复核：${review.transcription}\n${review.reason}`,
          carbon &&
            `终审：${carbon.transcription}\n${carbon.reason}${carbon.problemEvidence ? '\n上报依据：' + carbon.problemEvidence : ''}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
    }
    if (state === 'reviewing') {
      reviewRequested = true;
      setStage('review', 'active');
      text('review', '独立判分中…');
    }
    if (state === 'carbon') {
      finalRequested = true;
      setStage('carbon', 'active');
      text('carbon', '独立终审中…');
    }
    if (routing) text('reason', routing.reason);
    if (outcome) {
      text(
        'reason',
        [(routing?.required || routing?.fastHuman) && routing.reason, outcome.reason]
          .filter(Boolean)
          .join('；'),
      );
      const tag = summarizeDeduction({
        task: activeTask,
        decision,
        review,
        carbon,
        outcome,
      });
      $('deductionTag').hidden = !tag;
      text('deductionTag', tag);
      if (!review) {
        setStage('review', reviewRequested ? 'error' : 'skipped');
        text('review', reviewRequested ? '无有效复核结果' : '无需调用');
      }
      if (!carbon) {
        setStage('carbon', finalRequested ? 'error' : 'skipped');
        text('carbon', finalRequested ? '无有效终审结果' : '无需调用');
      }
    }
    if (idle) {
      for (const id of ['decision', 'review', 'carbon']) {
        if ($(id).textContent.endsWith('中…')) {
          setStage(id, 'error');
          text(id, '请求已结束，未取得结果');
        }
      }
    }
    if (record) {
      text(
        'metrics',
        `取图 ${record.metrics.acquireMs} · 快判 ${record.metrics.decisionMs} · 复核 ${record.metrics.reviewMs} · 终审 ${record.metrics.carbonMs} ms`,
      );
    }
  }

  return {
    setStage,
    resetEvidence,
    evidence,
    syncSettings,
    renderEvent,
    getCurrentImage: () => currentImage,
  };
}
