import { isModelId } from './model-id.mjs';

export const DESKTOP_MEMBER_NAMES = Object.freeze({
  workbuddy: 'WorkBuddy',
  'workbuddy-intl': 'WorkBuddy AI',
});

export const DESKTOP_MEMBERS = Object.freeze(Object.keys(DESKTOP_MEMBER_NAMES));
export const isDesktopMember = member => DESKTOP_MEMBERS.includes(member);

export function isDesktopModelId(member, model) {
  return isDesktopMember(member) && isModelId(model) && model.startsWith('[') && JSON.parse(model)[0] === member;
}
