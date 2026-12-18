import { createHash,randomUUID } from 'node:crypto';
import { HubError } from './store.mjs';
import { isDesktopMember } from './desktop-members.mjs';
const hash=t=>createHash('sha256').update(t,'utf8').digest('hex');
const reject=message=>{throw new HubError(409,'DESKTOP_READBACK',message);};

// A preview has no write access. Confirming only enables the paired device to
// submit an independently re-read reply for the *same* turn. The browser never
// receives a device ID, turn marker, run ID, claim ID or an agent credential.
export function createReadback({bridge,view,run}) {
  const proofs=new Map();
  const prune=()=>{
    for(const [key,p] of proofs) if(p.expires<=Date.now()) proofs.delete(key);
    while(proofs.size>24) proofs.delete(proofs.keys().next().value);
  };
  return async function readback(projectId,taskId,member,handoffId,input) {
    prune();
    if(!isDesktopMember(member) || !input || typeof input!=='object' ||
        !['preview','confirm'].includes(input.action) || Object.keys(input).some(k=>!['action','proof'].includes(k)))
      reject('请从收发记录重新选择原交办。');
    const api=bridge.forMember(member);
    const scope={projectId,taskId,handoffId};
    function verify() {
      const local=view(projectId,member);
      const pair=bridge.view(projectId,member);
      if(!local.managedHere || pair.state!=='paired') reject('请在本机配对的原设备上核对。');
      const row=api.row(handoffId);
      if(row?.purpose!=='daily' || row.recipient!==member || row.project_id!==projectId || row.task_id!==taskId ||
        row.delivery_state!=='needs_review' || row.device!==pair.deviceFingerprint) reject('交办状态已变化，请刷新原记录。');
      const job=api.reviewRun(row,scope,row.device);
      if(job.desktopReviewReason==='draft_incomplete') reject('桥未点击发送，不能从其他轮次代取回执。请核对未发送的草稿。');
      if(!job.desktopSentTokenHash && !job.desktopLegacyApproval && job.desktopReviewReason!=='unspecified')
        reject('找不到可核对的原发送记录。请检查桌面会话。');
      return {row,job,identity:hash(JSON.stringify([projectId,taskId,member,row.device,handoffId,row.input_version,
        row.run_id,row.delivery_claim,row.body]))};
    }
    const {row,job,identity}=verify();
    if(input.action==='preview') {
      const seen=await run(member,'preview-reply',[projectId,taskId,JSON.stringify(row.body)]).catch(()=>null);
      if(!seen || seen.member!==member || typeof seen.turnToken!=='string' || !/^[A-F0-9]{24}$/.test(seen.turnToken) ||
          typeof seen.answer!=='string' || !seen.answer.trim() || seen.answer.length>64000)
        reject('没有找到唯一、完整的原回复。请保持对应版本的原会话可见，等生成结束后再核对。');
      if(verify().identity!==identity) reject('交办在核对期间发生了变化。');
      const proof=randomUUID(),expires=Date.now()+2*60_000;
      const prior=job.desktopSentTokenHash || job.desktopLegacyApproval?.tokenHash;
      if(prior && hash(seen.turnToken)!==prior || job.desktopLegacyApproval?.expectedReplyHash &&
          job.desktopLegacyApproval.expectedReplyHash!==hash(seen.answer)) reject('原交办的回合或答复不符，已停止。');
      proofs.set(proof,{identity,expires,turnToken:seen.turnToken,answerHash:hash(seen.answer)});
      return {proof,expires,answer:seen.answer};
    }
    const preview=proofs.get(input.proof);
    if(!preview || preview.identity!==identity) reject('该预览已失效，请重新核对当前交办。');
    proofs.delete(input.proof);
    const {turnToken,answerHash}=preview;
    const seen=await run(member,'preview-reply',[projectId,taskId,JSON.stringify(row.body)]).catch(()=>null);
    if(!seen || seen.member!==member || seen.turnToken!==turnToken || typeof seen.answer!=='string' ||
        hash(seen.answer)!==answerHash || verify().identity!==identity || Date.now()>=preview.expires)
      reject('窗口、回合或答复已变动。请重新核对，工作台没有接收变化后的内容。');
    if(!job.desktopSentTokenHash && !job.desktopLegacyApproval) {
      api.authorizeRecovery(projectId,taskId,handoffId,{
        ...scope,runId:row.run_id,claimId:row.delivery_claim,inputVersion:row.input_version,
        requestId:randomUUID(),turnToken,confirmedVisibleExchange:true,
        expectedTextHash:hash(row.body),expectedReplyHash:answerHash,
      },row.device);
    }
    const permission=api.requireRecovery(api.row(handoffId),scope,row.device);
    if(permission.tokenHash!==hash(turnToken) || permission.expectedReplyHash && permission.expectedReplyHash!==answerHash)
      reject('取回授权与预览不匹配。');
    // Only the normal pinned recovery command can deliver a receipt.
    await run(member,'recover-reviewed',[projectId,taskId,handoffId,turnToken,answerHash],new AbortController()).catch(()=>null);
    const after=api.row(handoffId);
    if(after?.delivery_state!=='completed' || !after.receipt || after.delivery_claim!==row.delivery_claim)
      reject('工作台尚未确认取回。请保留原会话并刷新记录，无需重发。');
    return {recovered:true};
  };
}
