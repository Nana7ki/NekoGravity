import { POSES } from './behavior.js';

// The first status snapshot also carries the previous view's last expression.
// Keep work announcements and file receipts, but never replay an old tap.
export function skipTap(pet, source, openedAt = performance.timeOrigin) {
  return pet?.tapAt != null && (pet.tapAt < openedAt || (source != null && pet.source === source));
}

export function taskTitle(task, limit = 18, sanitize = text => text) {
  for (const value of [task?.title, task?.workspace]) {
    const text = String(value || '').trim();
    if (!text || /^(未命名会话|进行中的对话)$|[\\/]|\[(PATH|PRIVATE|REDACTED)\]/i.test(text) ||
        sanitize(text) !== text) continue;
    const chars = [...text];
    return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
  }
  return '';
}

// Shared by the desktop renderer (including the offline overlay) and the sidecar.
const tapLines = {
  petting: ['唔…手心暖暖的，再摸两下嘛~', '呼噜呼噜，耳朵都要被摸软啦~', '蹭蹭你，这样待着好舒服。', '这边也要摸摸，嘿嘿。'],
  happy: ['跟你待在一起就好开心~', '嘻嘻，被你逗笑啦！', '分你一半好心情，接好咯~', '一见到你，我就忍不住笑。'],
  curious_peek: ['嗯？凑这么近，怎么啦？', '让我也瞧一眼嘛~', '探个头，看看谁在找我。', '咦，你在偷看我呀？'],
  surprised: ['呀！吓我一跳啦~', '呜哇，偷袭犯规哦！', '咦，怎么突然点我呀？', '呀，耳朵一下就竖起来了！'],
  shy: ['呜…让我躲一下嘛。', '脸有点热热的…', '才、才没有害羞呢！', '你再看，我可要脸红啦。'],
  spit_proud: ['哼哼，夸我夸我~', '看我厉不厉害！', '让我得意一小会儿，嘿嘿。', '是不是超棒？快点点头嘛~'],
  coax: ['哼…好吧，这次就原谅你啦。', '摸摸头就算和好咯~', '消气了一点点…好啦，全消了！', '再蹭一下就不气啦。'],
  annoyedFace: ['哼！别老戳我脸嘛。', '气鼓鼓，不给你捏啦！', '先哄哄我再说！', '哼，这边脸也不给戳。'],
  annoyedBody: ['哼，让我缓一缓嘛。', '还在生气呢，耳朵都气歪了。', '轻轻摸头哄哄我嘛。', '先别戳啦，让我歇一会儿。'],
  dizzy: ['呜哇…眼前都在转圈圈！', '停、停一下，脑袋晕啦~', '好多小星星在绕着飞…', '晃得我找不着北啦。'],
  working: ['先敲完这一小段，马上陪你~', '哒哒哒，手指都快打结啦。', '我也在乖乖忙着呢~', '认真起来的我，有点帅吧？'],
  thinking: ['嘘，灵感好像刚冒了个头。', '让我再想一小会儿嘛~', '咦，我有个小主意！', '思路溜走了…等我抓它回来。'],
  wake: ['唔…揉揉眼睛，我醒啦~', '伸个大懒腰…怎么啦？', '刚做了个软绵绵的梦呢。', '迷迷糊糊…被你叫醒啦~'],
  head: ['唔…就这儿，舒服~', '另一边耳朵也要摸摸。', '呼噜声是不是太响啦？', '我把脑袋凑过来啦~'],
  face: ['诶嘿，干嘛偷偷戳我脸~', '痒！胡子都翘起来啦。', '你也凑过来，让我戳一下？', '鼻尖碰鼻尖，嘿嘿。'],
  body: ['嗯？找我什么事呀~', '嘿嘿，抓到你啦！', '我在听呢，你说。', '往你这边挪一点，挨着坐吧。'],
};

function workLines(action, tag, active) {
  const hour = new Date().getHours();
  const late = hour >= 23 || hour < 6;
  switch (action) {
    case 'petting': return [`摸摸头，陪你忙${tag}也有劲啦~`, `${tag}先放一放，手借我蹭蹭嘛。`];
    case 'happy': return [`忙${tag}也没忘了来看我，好开心~`, `给忙${tag}的你送个笑脸！`];
    case 'curious_peek': return [`探个头，${tag}还顺手吗？`, `咦，${tag}有新点子啦？`];
    case 'surprised': return [`呀！忙${tag}还有空偷袭我~`, `吓我一跳，还以为你在忙${tag}呢！`];
    case 'spit_proud': return [`陪你忙${tag}，我也值得夸一下吧？`, `哼哼，给${tag}打气我最拿手！`];
    case 'coaxed': return [`好啦，不气了，陪你慢慢弄${tag}。`, `和好啦，忙${tag}也别忘了摸摸我哦。`];
    case 'thinking': return [`想${tag}的时候，要不要一起发会儿呆？`, `唔，${tag}有新思路了吗？`];
    case 'working': return [
      active ? `正陪你忙${tag}呢，靠过来一点吧~` : `刚忙的${tag}还顺手吗？`,
      late ? `这么晚啦，忙${tag}也要歇歇呀。` : `忙${tag}的间隙，一起伸个懒腰吧~`,
    ];
    default: return null;
  }
}

function tapGroup({ zone, pose, event, wasSleeping, wasAnnoyed }) {
  if (event === 'pet') return ['petting', 'petting'];
  if (wasSleeping) return [pose || 'curious_peek', 'wake'];
  if (wasAnnoyed) pose = zone === 'head' || pose === 'coaxed' ? 'coaxed' : 'annoyed';
  if (pose === 'coaxed') return [pose, 'coax'];
  if (pose === 'annoyed') return [pose, zone === 'face' ? 'annoyedFace' : 'annoyedBody'];
  if (Object.hasOwn(POSES, pose) && Object.hasOwn(tapLines, pose)) return [pose, pose];
  if (event === 'poke' || zone === 'face') return ['surprised', 'face'];
  return zone === 'head' ? ['petting', 'head'] : ['happy', 'body'];
}

// Keep the five-tap cadence independent of each pose's line rotation. Explicit
// seeds are stateless so previews and tests never advance the live sequence.
export function createTapReactor() {
  let taps = 0;
  const cursors = new Map();
  return function react(info, tag, active) {
    const [action, group] = tapGroup(info);
    const seeded = Number.isFinite(info.seed);
    if (!seeded && info.event !== 'pet') ++taps;
    const n = seeded ? Math.abs(Math.floor(info.seed)) : taps;
    const mention = info.mentionWork ?? (n % 5 === 0);
    const eligible = tag && mention && group !== 'wake' && info.event !== 'pet'
      && !['annoyed', 'dizzy', 'shy'].includes(info.pose);
    const work = eligible && workLines(action, tag, active);
    const lines = work || tapLines[group];
    const key = work ? 'work:' + action : group;
    const i = seeded ? n : cursors.get(key) || 0;
    if (!seeded) cursors.set(key, (i + 1) % lines.length);
    return { action, bubble: lines[i % lines.length] };
  };
}
