import { MEMBER_PROFILES } from '../constants/members';
import type { AssistantMemberId as Member } from '../types/hub';

// Routing syntax is deliberately confined to the address line. Names, examples
// and email addresses in a sentence are never treated as extra recipients.
const names: [Member, RegExp][] = [
  ['workbuddy-intl', /^(?:workbuddy(?:-intl|\s*国际版|\s*AI(?:\s*[（(]国际版[）)])?)|wb\s*国际|国际版)/i],
  ['workbuddy', /^(?:workbuddy(?:\s*国内版|[（(]国内版[）)])?|wb\s*国内|国内版)/i],
  ['gemini', /^gemini/i],
  ['antigravity', /^antigravity/i],
  ['codex', /^codex/i],
  ['deepseek', /^deepseek/i],
];

function address(text: string) {
  if (!/^[@＠]/.test(text)) return;
  for (const [member, rx] of names) {
    const name = rx.exec(text.slice(1))?.[0];
    if (!name) continue;
    const rest = text.slice(1+name.length);
    if (/^(?:$|[\s@＠、，,。！？:：;；→]|->|和\s*[@＠]|请|分别|各自|阅读|读一下|来对比|再对比|负责|进行|做对比|对比|汇总|总结|比较|整合|复核|直接|继续|接手|制作|撰写|选择|执行|安排|写成|完成)/.test(rest)) {
      return {member, rest};
    }
  }
}

export const firstAddress = (text: string) => address(text.trimStart())?.member ?? null;
export const addressTag = (member: Member) => '@'+MEMBER_PROFILES[member].name;
export const shortName = (member: Member) => member==='workbuddy' ? 'WorkBuddy' :
  member==='workbuddy-intl' ? 'WB 国际' : MEMBER_PROFILES[member].name;

// An explicit instruction at the end can also name the reviewer. Limit this
// shortcut to a complete positive phrase, so edits do not erase other prose.
function finalHandoff(text:string) {
  const handback=/(?:^|[，,。；;、\s])(?:收齐后|然后|最后|再)?(?:交给|交由|由|让|请)\s*([@＠][^，,。；;、!！?\n]{2,56}?)\s*[。.!！]?\s*$/u.exec(text);
  if (!handback || /(?:不|别|无需|不要|不能|不得|禁止|不用|不要再|请勿|切勿|勿)\s*$/.test(text.slice(0,handback.index))) return;
  const who=address(handback[1]);
  if (!who || !/^\s*(?:来|再|负责|进行|做|直接|继续)?\s*(?:(?:对比汇总|对比|汇总|比较|整合|总结|复核)(?:一下|结果|各自的结论|并汇总)?|接手(?:处理|执行)?|制作(?:游戏|原型|成品)|撰写(?:论文|报告|初稿|正文)|写成(?:论文|报告|初稿|正文)|(?:自行)?选择(?:最佳|最优)方案(?:并执行)?|执行(?:方案)?|安排(?:下一|第二|第三)阶段)$/u.test(who.rest)) return;
  return {member:who.member,body:text.slice(0,handback.index).trimEnd()};
}

export function conversationRoute(text: string) {
  const members: Member[] = [];
  let tail = text.trimStart();
  let reviewer: Member | null = null;
  let inferred = false;
  let duplicate = false;
  for (;;) {
    const next = address(tail);
    if (!next) break;
    if (!members.includes(next.member)) members.push(next.member);
    else duplicate = true;
    tail = next.rest.replace(/^\s*(?:[，,、。！？:：;；]|和(?=\s*[@＠]))?\s*/, '');
  }
  // The picker writes "→ @Codex" between the recipients and the user text.
  const arrow = members.length && /^(?:→|->)\s*/.exec(tail);
  if (arrow) {
    const who = address(tail.slice(arrow[0].length));
    if (who) {
      reviewer = who.member;
      tail = who.rest.replace(/^\s*[，,：:]?\s*/, '');
    }
  }
  // Allow a natural trailing instruction after two explicit recipients.
  // Require @ and a complete action. A name alone is not consent.
  if (members.length>=2 && !reviewer) {
    const who=finalHandoff(tail);
    if (who) {
      reviewer = who.member;
      inferred = true;
    }
  }
  const workers = members.filter(member=>member!==reviewer);
  const pending = members.length && /^(?:(?:→|->)\s*)?[@＠]/.test(tail);
  return {members:workers, reviewer, inferred, duplicate,
    body:members.length ? tail : text, all: reviewer ? [...workers,reviewer] : workers,
    invalid: Boolean(members.length && !workers.length || pending || arrow && !reviewer)};
}

export function composeRoute(members: Member[], reviewer: Member|null, body: string) {
  const unique = [...new Set(members)].filter(id=>id!==reviewer);
  const tags = unique.map(addressTag).join(' ');
  return (tags ? tags + ' ' + (reviewer ? '→ '+addressTag(reviewer)+' ' : '') : '') + body;
}

export function changeReviewer(text:string, next: Member|null) {
  const route=conversationRoute(text);
  const members=route.members.filter(m=>m!==next);
  const body=route.inferred ? finalHandoff(route.body)?.body ?? route.body : route.body;
  return composeRoute(members,next,body);
}

export function mentionQuery(text: string) {
  const {body,members,reviewer}=conversationRoute(text);
  const query= /^(?:→\s*|->\s*)?[@＠]([^\s@＠，,。！？:：]{0,32})$/.exec(body.trimStart());
  if (!query || reviewer && !members.length) return null;
  return {query:query[1].toLowerCase(),reviewing:/^(?:→|->)/.test(body),members,reviewer};
}

export function insertAddress(text: string, id: Member, multi: boolean) {
  const route = conversationRoute(text);
  const query = mentionQuery(text);
  if (!multi || !route.members.length) return addressTag(id)+' '+(query?'':route.body);
  if (query?.reviewing) return composeRoute(route.members,id,'');
  if (route.reviewer===id) return changeReviewer(text,null);
  const next = route.members.includes(id) ? route.members.filter(m=>m!==id) : [...route.members, id];
  return composeRoute(next,route.reviewer,query?'':route.body);
}
