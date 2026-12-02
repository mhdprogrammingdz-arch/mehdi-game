import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const categories = new Set(['riddles','knowledge','technology','politics','history','mathematics','challenge','friends']);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
// Canonicalize Arabic, Arabizi (7/3/5...) and common French-style spellings
// before comparing a nickname with the active blacklist.
const normalizeNickname = (value: string) => {
  let s = value.normalize('NFKD').toLocaleLowerCase('fr')
    .replace(/[\\u0300-\\u036f]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '');
  const arabicToLatin: Record<string, string> = {
    'ا':'a','ب':'b','ت':'t','ث':'th','ج':'j','ح':'h','خ':'kh',
    'د':'d','ذ':'dh','ر':'r','ز':'z','س':'s','ش':'sh','ص':'s',
    'ض':'d','ط':'t','ظ':'z','ع':'a','غ':'gh','ف':'f','ق':'q',
    'ك':'k','ل':'l','م':'m','ن':'n','ه':'h','و':'w','ي':'y'
  };
  s = s.replace(/[\u0621-\u064A]/g, ch => arabicToLatin[ch] ?? ch);
  // Arabizi digits commonly used instead of Arabic consonants.
  s = s.replace(/2/g,'a').replace(/3/g,'a').replace(/5/g,'kh')
    .replace(/6/g,'t').replace(/7/g,'h').replace(/8/g,'gh').replace(/9/g,'q');
  // Common French/Latin spellings of Arabic sounds.
  s = s.replace(/ou/g,'w').replace(/oo/g,'w').replace(/ch/g,'sh');
  return s.replace(/[^a-z0-9]/g, '');
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!url || !serviceKey || !authHeader.startsWith('Bearer ')) return json({ error: 'يلزم تسجيل جلسة لاعب صالحة.' }, 401);
  const authClient = createClient(url, Deno.env.get('SUPABASE_ANON_KEY') ?? '', { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } });
  const { data: authData, error: authError } = await authClient.auth.getUser();
  if (authError || !authData.user) return json({ error: 'جلسة اللاعب غير صالحة. أعد تحميل الصفحة.' }, 401);
  const userId = authData.user.id;
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  try {
    const body = await req.json();
    if (body.action === 'register') {
      const nickname = String(body.nickname ?? '').trim().replace(/\s+/g, ' ');
      if (nickname.length < 2 || nickname.length > 24) return json({ error: 'الاسم يجب أن يكون بين حرفين و24 حرفاً.' }, 400);
      // Block disguised variants too: spaces, punctuation, emoji and added digits are ignored.
      const normalizedNickname = normalizeNickname(nickname);
      const { data: blockedWords, error: blockedError } = await db.from('blocked_player_words').select('word').eq('active', true);
      if (blockedError) throw blockedError;
      const isBlocked = (blockedWords ?? []).some((entry: { word: string }) => {
        const blocked = normalizeNickname(String(entry.word ?? ''));
        return blocked.length > 0 && normalizedNickname.includes(blocked);
      });
      if (isBlocked) return json({ error: 'هذا الاسم أو أحد أشكاله غير مسموح. اختر اسماً آخر.' }, 400);
      // Nicknames are global identities: reject a name already owned by another account.
      // The database unique index added by the companion migration is the final race-safe guard.
      const { data: nameOwner, error: nameError } = await db.from('brain_players')
        .select('id,user_id,nickname')
        .ilike('nickname', nickname)
        .neq('user_id', userId)
        .limit(1)
        .maybeSingle();
      if (nameError) throw nameError;
      if (nameOwner) return json({ error: 'هذا الاسم مستخدم بالفعل. اختر اسماً آخر لاستخدامه.' }, 409);

      const { data, error } = await db.from('brain_players').upsert({ user_id: userId, nickname }, { onConflict: 'user_id' }).select('id,nickname,avatar_url').single();
      if (error) {
        if (error.code === '23505') return json({ error: 'هذا الاسم مستخدم بالفعل. اختر اسماً آخر لاستخدامه.' }, 409);
        throw error;
      }
      return json({ player: data });
    }
    const { data: player, error: playerError } = await db.from('brain_players').select('id,nickname,avatar_url').eq('user_id', userId).maybeSingle();
    if (playerError) throw playerError;
    if (!player) return json({ error: 'لم يتم العثور على لاعب مرتبط بهذه الجلسة. سجّل اسمك مرة واحدة للمتابعة.' }, 403);

    if (body.action === 'avatar_save') {
      const avatarUrl = String(body.avatar_url ?? '');
      const expectedPrefix = url + '/storage/v1/object/public/player-avatars/' + userId + '/';
      if (avatarUrl.length > 2048 || !avatarUrl.startsWith(expectedPrefix)) {
        return json({ error: 'رابط الصورة غير صالح أو لا يخص حسابك.' }, 400);
      }
      const { data, error } = await db.from('brain_players')
        .update({ avatar_url: avatarUrl })
        .eq('id', player.id)
        .select('id,nickname,avatar_url')
        .single();
      if (error) throw error;
      return json({ player: data, saved: true });
    }

    if (body.action === 'profile_get') {
      const { data, error } = await db.from('brain_player_profiles')
        .select('avatar_gender,equipped_outfit,owned_outfits,gems,unlocked_badges,pending_rewards,claimed_rewards,daily_missions')
        .eq('player_id', player.id).maybeSingle();
      if (error) throw error;
      return json({ profile: data });
    }

    if (body.action === 'profile_save') {
      const profile = body.profile ?? {};
      const validOutfits = new Set(['starter','forest','street','violet','chrome','inferno','royal','phantom']);
      const gender = profile.avatar_gender === 'male' || profile.avatar_gender === 'female' ? profile.avatar_gender : null;
      const owned = Array.isArray(profile.owned_outfits)
        ? [...new Set(profile.owned_outfits.map((x: unknown) => String(x)).filter((x: string) => validOutfits.has(x)))].slice(0, 8)
        : ['starter'];
      if (!owned.includes('starter')) owned.unshift('starter');
      const equipped = validOutfits.has(String(profile.equipped_outfit)) && owned.includes(String(profile.equipped_outfit))
        ? String(profile.equipped_outfit) : 'starter';
      const safeArray = (value: unknown) => Array.isArray(value) ? [...new Set(value.map((x: unknown) => String(x).slice(0, 80)))].slice(0, 200) : [];
      const safeObject = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      const gems = Math.max(0, Math.min(100000000, Math.floor(Number(profile.gems) || 0)));
      const row = {
        player_id: player.id,
        avatar_gender: gender,
        equipped_outfit: equipped,
        owned_outfits: owned,
        gems,
        unlocked_badges: safeArray(profile.unlocked_badges),
        pending_rewards: safeArray(profile.pending_rewards),
        claimed_rewards: safeArray(profile.claimed_rewards),
        daily_missions: safeObject(profile.daily_missions),
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await db.from('brain_player_profiles')
        .upsert(row, { onConflict: 'player_id' })
        .select('avatar_gender,equipped_outfit,owned_outfits,gems,unlocked_badges,pending_rewards,claimed_rewards,daily_missions')
        .single();
      if (error) throw error;
      return json({ profile: data, saved: true });
    }

    if (body.action === 'friend_people') {
      const friendRows: any[] = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await db.from('brain_questions')
          .select('id')
          .eq('category', 'friends')
          .eq('active', true)
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const page = data ?? [];
        friendRows.push(...page);
        if (page.length < pageSize) break;
      }
      const peopleBySlug = new Map<string, number>();
      for (const row of friendRows) {
        const match = String(row.id ?? '').match(/^friends-(.+)-\d+$/u);
        if (!match) continue;
        const slug = match[1];
        peopleBySlug.set(slug, (peopleBySlug.get(slug) ?? 0) + 1);
      }
      const knownNames: Record<string, string> = {
        sireen: 'سرين',
        abdelhadi: 'عبد هادي',
        mehdi: 'Mehdi',
      };
      const people = [...peopleBySlug.entries()]
        .map(([slug, questionCount]) => ({
          slug,
          name: knownNames[slug] ?? slug.replace(/[-_]+/g, ' '),
          questionCount,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
      return json({ people });
    }

    // Restore returns the existing database identity without changing its nickname.
    if (body.action === 'restore') {
      return json({ player });
    }

    if (body.action === 'player_stats') {
      const rows: any[] = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await db.from('brain_scores')
          .select('score,category,played_on,created_at')
          .eq('player_id', player.id)
          .order('created_at', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const page = data ?? [];
        rows.push(...page);
        if (page.length < pageSize) break;
      }
      const totalScore = rows.reduce((sum: number, row: any) => sum + (Number(row.score) || 0), 0);
      const bestScore = rows.reduce((best: number, row: any) => Math.max(best, Number(row.score) || 0), 0);
      const byCategory = new Map<string, number>();
      for (const row of rows) {
        const category = String(row.category ?? 'unknown');
        byCategory.set(category, (byCategory.get(category) ?? 0) + (Number(row.score) || 0));
      }
      const categoryStats = [...byCategory.entries()]
        .map(([category, score]) => ({ category, score }))
        .sort((a, b) => b.score - a.score);
      return json({
        totalScore,
        rounds: rows.length,
        bestScore,
        averageScore: rows.length ? Math.round((totalScore / rows.length) * 10) / 10 : 0,
        categoryStats,
      });
    }

    if (body.action === 'leaderboard') {
      // Global permanent leaderboard: combine verified scores from every game
      // category and every date, keeping exactly one row per player account.
      // Paginate because Supabase may cap a single response at 1,000 rows.
      const allScores: any[] = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await db.from('brain_scores')
          .select('player_id,score,category,played_on,created_at,brain_players!inner(id,nickname,avatar_url)')
          .order('created_at', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const page = data ?? [];
        allScores.push(...page);
        if (page.length < pageSize) break;
      }

      const grouped = new Map<string, { nickname: string; avatar_url: string | null; category: string; score: number; rounds: number; wins: number; played_on: string }>();
      for (const row of allScores) {
        const nickname = String(row.brain_players?.nickname ?? 'لاعب').trim().replace(/\s+/g, ' ');
        const avatarUrl = row.brain_players?.avatar_url ? String(row.brain_players.avatar_url) : null;
        const key = String(row.player_id);
        const existing = grouped.get(key);
        const roundScore = Number(row.score) || 0;
        if (existing) {
          existing.score += roundScore;
          existing.rounds += 1;
          if (roundScore >= 5) existing.wins += 1;
        } else {
          grouped.set(key, { nickname, avatar_url: avatarUrl, category: 'all', score: roundScore, rounds: 1, wins: roundScore >= 5 ? 1 : 0, played_on: row.played_on });
        }
      }
      const results = [...grouped.entries()]
        .sort((a, b) => b[1].score - a[1].score || b[1].rounds - a[1].rounds || a[1].nickname.localeCompare(b[1].nickname, 'ar'))
        .slice(0, 100);
      // Character choice is account data: load it from the cloud so every visitor
      // sees the same selected model, regardless of their own browser storage.
      const topPlayerIds = results.map(([playerId]) => playerId);
      const profilesByPlayer = new Map<string, any>();
      for (let i = 0; i < topPlayerIds.length; i += 500) {
        const batch = topPlayerIds.slice(i, i + 500);
        if (!batch.length) continue;
        const { data: profiles, error: profileError } = await db.from('brain_player_profiles')
          .select('player_id,avatar_gender,equipped_outfit')
          .in('player_id', batch);
        if (profileError) throw profileError;
        for (const profile of profiles ?? []) profilesByPlayer.set(String(profile.player_id), profile);
      }
      return json({ results: results.map(([playerId, row]) => {
        const profile = profilesByPlayer.get(playerId);
        return {
          ...row,
          avatar_gender: profile?.avatar_gender === 'male' || profile?.avatar_gender === 'female' ? profile.avatar_gender : null,
          equipped_outfit: profile?.equipped_outfit ?? 'starter',
        };
      }) });
    }
    if (body.action === 'start') {
      // The selected friend is authoritative: never let a stale/mismatched
      // category value route a friends round through the global no-repeat rule.
      const requestedFriendPerson = String(body.friendPerson ?? '').trim();
      const requestedCategory = String(body.category ?? '').trim();
      // Keep the friends category authoritative even if the selected-person
      // field is missing or stale; validate the person separately below.
      const category = requestedCategory === 'friends' || requestedFriendPerson
        ? 'friends'
        : requestedCategory;
      if (!categories.has(category)) return json({ error: 'القسم غير صحيح.' }, 400);
      const normalize = (value: unknown) => String(value ?? '')
        .normalize('NFKC')
        .toLocaleLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

      // Load the complete active question bank so uniqueness is enforced
      // across every category, not just inside the selected category.
      const rawPool: any[] = [];
      const questionPageSize = 1000;
      for (let from = 0; ; from += questionPageSize) {
        const { data: page, error } = await db.from('brain_questions')
          .select('id,category,question,options')
          .eq('active', true)
          .order('id', { ascending: true })
          .range(from, from + questionPageSize - 1);
        if (error) throw error;
        rawPool.push(...(page ?? []));
        if (!page || page.length < questionPageSize) break;
      }
      if (!rawPool.length) return json({
        error: 'لا توجد أسئلة نشطة في قاعدة البيانات.',
        diagnostic: { category, rawQuestions: 0 }
      }, 409);

      // Fetch answer keys in small batches to avoid request-size limits.
      const answerKeyById = new Map<string, number>();
      const questionIds = rawPool.map((q: any) => String(q.id));
      for (let i = 0; i < questionIds.length; i += 500) {
        const batch = questionIds.slice(i, i + 500);
        const { data: keyRows, error: keyError } = await db.from('brain_answer_keys')
          .select('question_id,correct_index')
          .in('question_id', batch);
        if (keyError) throw keyError;
        for (const row of keyRows ?? []) {
          answerKeyById.set(String(row.question_id), Number(row.correct_index));
        }
      }

      // One normalized question wording can exist only once in the global pool.
      const uniqueQuestions = new Map<string, any>();
      for (const q of rawPool) {
        const opts = Array.isArray(q.options) ? q.options.map((x: unknown) => normalize(x)) : [];
        const correctIndex = answerKeyById.get(String(q.id));
        if (!normalize(q.question) || opts.length !== 4 || !Number.isInteger(correctIndex) || correctIndex! < 0 || correctIndex! > 3) continue;
        const duplicateKey = normalize(q.question);
        if (!uniqueQuestions.has(duplicateKey)) uniqueQuestions.set(duplicateKey, q);
      }
      const globalPool = [...uniqueQuestions.values()];
      const friendPerson = requestedFriendPerson;
      if (category === 'friends' && !/^[\p{L}\p{N}_-]{1,64}$/u.test(friendPerson)) {
        return json({ error: 'اختر الشخص الذي تريد الإجابة عن أسئلته.' }, 400);
      }
      const friendPrefix = category === 'friends' ? `friends-${friendPerson}-` : '';
      const pool = category === 'challenge'
        ? globalPool
        : category === 'friends'
          ? globalPool.filter((q: any) => q.category === 'friends' && String(q.id).startsWith(friendPrefix))
          : globalPool.filter((q: any) => q.category === category);
      if (!pool.length) return json({
        error: 'لا توجد أسئلة صالحة لهذا القسم بعد إزالة الأسئلة المكررة.',
        diagnostic: { category, activeQuestions: rawPool.length, validUniqueGlobalQuestions: globalPool.length }
      }, 409);

      // A player's submitted questions are tracked globally across all categories.
      // Abandoned/unsubmitted rounds never consume questions.
      const pastRounds: any[] = [];
      const historyPageSize = 1000;
      for (let from = 0; ; from += historyPageSize) {
        const { data: historyPage, error: historyError } = await db.from('brain_sessions')
          .select('id,category,question_ids,created_at,submitted_at')
          .eq('player_id', player.id)
          .not('submitted_at', 'is', null)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + historyPageSize - 1);
        if (historyError) throw historyError;
        const page = historyPage ?? [];
        pastRounds.push(...page);
        if (page.length < historyPageSize) break;
      }

      // Friend rounds have an independent history per selected person.
      // Other categories keep the original global no-repeat history.
      const relevantPastRounds = category === 'friends'
        ? pastRounds.filter((round: any) => round.category === 'friends'
            && Array.isArray(round.question_ids)
            && round.question_ids.some((id: unknown) => String(id).startsWith(friendPrefix)))
        : pastRounds;
      // Compare wording, not only row IDs, because duplicate prompts may have
      // different IDs in different categories. For friends, only this person's IDs count.
      const seenQuestionIds = [...new Set(relevantPastRounds.flatMap((round: any) =>
        Array.isArray(round.question_ids) ? round.question_ids.map(String) : []
      ))].filter((id: string) => category !== 'friends' || id.startsWith(friendPrefix));
      const seenQuestionTexts = new Set<string>();
      for (let i = 0; i < seenQuestionIds.length; i += 500) {
        const batch = seenQuestionIds.slice(i, i + 500);
        const { data: oldQuestions, error: oldQuestionsError } = await db.from('brain_questions')
          .select('id,question')
          .in('id', batch);
        if (oldQuestionsError) throw oldQuestionsError;
        for (const oldQuestion of oldQuestions ?? []) {
          const wording = normalize(oldQuestion.question);
          if (wording) seenQuestionTexts.add(wording);
        }
      }
      const shuffle = <T>(items: T[]) => {
        const result = [...items];
        for (let i = result.length - 1; i > 0; i--) {
          const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
          [result[i], result[j]] = [result[j], result[i]];
        }
        return result;
      };

      const unseenGlobal = globalPool.filter((q: any) => !seenQuestionTexts.has(normalize(q.question)));
      const unseen = pool.filter((q: any) => !seenQuestionTexts.has(normalize(q.question)));
      let chosen: any[];
      if (unseen.length > 0) {
        // Use every unseen question for this player/person before starting a new cycle.
        chosen = shuffle(unseen).slice(0, Math.min(10, unseen.length));
      } else if (category === 'friends') {
        // Friends mode is intentionally repeatable: once this person's bank is exhausted,
        // start another shuffled cycle immediately, regardless of unseen questions elsewhere.
        chosen = shuffle(pool).slice(0, Math.min(10, pool.length));
      } else if (unseenGlobal.length > 0) {
        // This category is exhausted for this player, but other categories still
        // contain unseen questions. Do not silently repeat; ask them to switch.
        return json({
          error: 'لقد أكملت الأسئلة الجديدة في هذا القسم. اختر قسماً آخر لمتابعة أسئلة لم تظهر لك من قبل.',
          diagnostic: { category, unseenInSelectedCategory: 0, unseenAcrossAllCategories: unseenGlobal.length }
        }, 409);
      } else {
        // The player has exhausted the entire global bank: begin a fresh cycle.
        let shuffled = shuffle(pool);
        const lastRound = relevantPastRounds[relevantPastRounds.length - 1];
        const lastIds = (lastRound?.question_ids ?? []).map(String);
        const sameOrder = (a: any[], b: string[]) =>
          a.length === b.length && a.every((q, i) => String(q.id) === b[i]);
        if (shuffled.length > 1 && sameOrder(shuffled.slice(0, Math.min(10, shuffled.length)), lastIds)) {
          [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
        }
        chosen = shuffled.slice(0, Math.min(10, shuffled.length));
      }

      const { data: session, error: sessionError } = await db.from('brain_sessions').insert({
        player_id: player.id, category, question_ids: chosen.map((q: any) => q.id),
      }).select('id,expires_at').single();
      if (sessionError) throw sessionError;
      return json({ sessionId: session.id, expiresAt: session.expires_at, questions: chosen });
    }
    if (body.action === 'submit') {
      const sessionId = String(body.sessionId ?? '');
      const answers = body.answers;
      if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !Array.isArray(answers)) return json({ error: 'صيغة الإجابات غير صحيحة.' }, 400);
      const { data: session, error: sessionError } = await db.from('brain_sessions').select('id,player_id,expires_at,submitted_at').eq('id', sessionId).maybeSingle();
      if (sessionError) throw sessionError;
      if (!session || session.player_id !== player.id) return json({ error: 'الجولة غير موجودة لهذا اللاعب.' }, 404);
      if (session.submitted_at) return json({ error: 'تم إرسال نتيجة هذه الجولة سابقاً.' }, 409);
      if (new Date(session.expires_at).getTime() < Date.now()) return json({ error: 'انتهت صلاحية الجولة.' }, 410);
      const { data, error } = await db.rpc('submit_brain_session', { p_session_id: sessionId, p_answers: answers });
      if (error) {
        if (error.message?.includes('already_submitted')) return json({ error: 'تم إرسال نتيجة هذه الجولة سابقاً.' }, 409);
        if (error.message?.includes('session_expired')) return json({ error: 'انتهت صلاحية الجولة.' }, 410);
        if (error.code === '22023') return json({ error: 'الإجابات غير صالحة أو مكررة.' }, 400);
        throw error;
      }
      const row = data?.[0];
      return json({ verified: true, score: row.score, total: answers.length, category: row.category, message: 'تم التحقق من النتيجة وتسجيلها على الخادم.' });
    }
    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    console.error('brain-game error:', e);
    return json({ error: 'حدث خطأ داخلي أثناء معالجة الجولة.' }, 500);
  }
});
