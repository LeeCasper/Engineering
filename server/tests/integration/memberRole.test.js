'use strict'

const db = require('../../src/db/pool')
const cache = require('../../src/cache')
const { prepareDatabase } = require('./helpers/db')
const request = require('./helpers/request')
const auth = require('./helpers/auth')
const fixtures = require('./helpers/fixtures')
const mini = require('./helpers/mini')

const phone = '13800001111'
let token, a, b

beforeAll(() => prepareDatabase())
afterAll(async () => {
  await db.close()
  await cache.close()
})
beforeEach(async () => {
  await cache.flush()
  await fixtures.resetBusinessTables()
  token = (await auth.createAndLogin({ username: 'member-role', role: 'owner' })).token
  a = await mini.createProject({ name: '甲' })
  b = await mini.createProject({ name: '乙' })
})

function invite(projectId, role, number = phone) {
  return request.authed('post', `/admin/projects/${projectId}/members`, token).send({ phone: number, role })
}

function remove(projectId, memberId) {
  return request.authed('delete', `/admin/projects/${projectId}/members/${memberId}`, token)
}

async function accountRole() {
  return (await db.queryOne('SELECT role FROM user WHERE phone = ?', [phone])).role
}

it('移除最后一项工长关系后，同一手机号可在其他项目重新确认为业主，旧权限不恢复', async () => {
  const wx = await mini.login('role-change')
  await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(200)
  await mini.verifyRealName(wx.token).expect(200)
  await invite(a, 'foreman', '13800002222').expect(200) // 先占主工长名额
  const old = (await invite(a, 'foreman').expect(200)).body.data
  await mini.authed('post', `/invitations/${old.memberId}/confirm`, wx.token).expect(200)
  const report = await db.query(
    `INSERT INTO progress_report (project_id, project_item_id, user_id, progress, content, client_request_id)
     VALUES (?, 1, ?, 50, '现场进度', 'role-history')`,
    [a, wx.userId]
  )
  await remove(a, old.memberId).expect(200)
  expect(await accountRole()).toBeNull()

  const next = (await invite(b, 'owner', '+86 138-0000-1111').expect(200)).body.data
  expect(next).toMatchObject({ userId: wx.userId, status: 'pending', isPrimaryOwner: true, isPrimaryForeman: false })
  expect(await accountRole()).toBe('owner')
  await mini.authed('get', `/projects/${b}`, wx.token).expect(404)
  await mini.authed('post', `/invitations/${next.memberId}/confirm`, wx.token).expect(200)
  await mini.authed('get', `/projects/${b}`, wx.token).expect(200)
  await mini.authed('get', `/projects/${a}`, wx.token).expect(404)
  expect(await db.queryOne('SELECT role, status FROM project_member WHERE id = ?', [old.memberId]))
    .toEqual({ role: 'foreman', status: 'removed' })
  expect(await db.queryOne('SELECT user_id, content FROM progress_report WHERE id = ?', [report.insertId]))
    .toEqual({ user_id: wx.userId, content: '现场进度' })
})

it('旧数据仅剩 removed：重新邀请直接修复原占位账号，微信合并沿用新角色', async () => {
  const old = (await invite(a, 'foreman')).body.data
  await db.query("UPDATE project_member SET status = 'removed' WHERE id = ?", [old.memberId])
  const next = (await invite(b, 'owner').expect(200)).body.data
  expect(next.userId).toBe(old.userId)
  const wx = await mini.login('legacy-role')
  const bind = await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(200)
  expect(bind.body.data.merged).toBe(true)
  expect(await accountRole()).toBe('owner')
})

it.each(['pending', 'active'])('其他租户仍有 %s 关系，移除本项目工长后不能改绑或泄露项目', async (status) => {
  const tenantId = await fixtures.createTenant()
  const foreign = await mini.createProject({ name: '外租户项目', tenantId })
  await invite(a, 'foreman', '13800002222')
  const old = (await invite(a, 'foreman')).body.data
  await mini.addMember({ projectId: foreign, userId: old.userId, role: 'foreman', status })
  await remove(a, old.memberId).expect(200)
  const conflict = await invite(b, 'owner').expect(409)
  expect(conflict.body.data).toEqual({ roleLocked: true, currentRole: 'foreman' })
  expect(JSON.stringify(conflict.body)).not.toContain('外租户项目')
  expect(await accountRole()).toBe('foreman')
  await invite(b, 'foreman').expect(200)
})

it('拒绝最后一项邀请后释放角色，批量分配仍受后续有效角色约束', async () => {
  const wx = await mini.login('role-reject')
  await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(200)
  const old = (await invite(a, 'owner')).body.data
  await mini.authed('post', `/invitations/${old.memberId}/reject`, wx.token).expect(200)
  expect(await accountRole()).toBeNull()
  const batch = await request.authed('post', '/admin/projects/batch/assign', token).send({ projectIds: [b], phone })
  expect(batch.body.data.successCount).toBe(1)
  expect(await accountRole()).toBe('foreman')
  await invite(a, 'owner').expect(409)
})

it('旧数据有多个有效角色，即使账号字段与本次请求一致也不能继续邀请', async () => {
  const { userId } = (await invite(a, 'foreman')).body.data
  await mini.addMember({ projectId: await mini.createProject(), userId, role: 'supervisor' })
  const conflict = await invite(b, 'foreman').expect(409)
  expect(conflict.body.data.roleConflict).toBe(true)
  expect(await db.count('FROM project_member WHERE project_id = ?', [b])).toBe(0)
})

it('历史账号并发收到不同角色的邀请，只有一种角色成功', async () => {
  const old = (await invite(a, 'foreman')).body.data
  await db.query("UPDATE project_member SET status = 'removed' WHERE id = ?", [old.memberId])
  const c = await mini.createProject()
  const results = await Promise.all([invite(b, 'owner'), invite(c, 'supervisor')])
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  const rows = await db.query("SELECT role FROM project_member WHERE user_id = ? AND status = 'pending'", [old.userId])
  expect(rows).toEqual([{ role: await accountRole() }])
})

it('拒绝最后一条主工长邀请后，可受邀成为另一项目的临时业主', async () => {
  const wx = await mini.login('role-reject-foreman')
  await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(200)
  const old = (await invite(a, 'foreman')).body.data
  await mini.authed('post', `/invitations/${old.memberId}/reject`, wx.token).expect(200)
  await invite(b, 'owner', '13800002222').expect(200)
  const next = (await invite(b, 'owner').expect(200)).body.data
  expect(next).toMatchObject({ ownerType: 'temporary', isPrimaryOwner: false, isPrimaryForeman: false })
  expect(await db.queryOne('SELECT status, is_primary FROM project_member WHERE id = ?', [old.memberId]))
    .toEqual({ status: 'removed', is_primary: 0 })
})

it('占位账号没有回填角色时，微信合并不能绕过待确认的角色约束', async () => {
  const placeholder = await mini.createPlaceholderUser(phone)
  await mini.addMember({ projectId: a, userId: placeholder, role: 'foreman', status: 'pending' })
  const wx = await mini.login('role-merge-guard')
  await db.query("UPDATE user SET role = 'owner' WHERE id = ?", [wx.userId])
  await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(409)
  expect(await db.queryOne('SELECT openid, role FROM user WHERE id = ?', [placeholder]))
    .toEqual({ openid: null, role: null })
})

it('跨项目改邀业主后，原项目签到详情及统计仍标为工长', async () => {
  const visitModel = require('../../src/models/visitRecord.model')
  await invite(a, 'foreman', '13800002222')
  const old = (await invite(a, 'foreman')).body.data
  await db.query("UPDATE project_member SET status = 'active' WHERE id = ?", [old.memberId])
  const visit = await visitModel.create({
    projectId: a, userId: old.userId, checkinAt: '2026-11-10 09:00:00',
    checkinLat: 31.2304, checkinLng: 121.4737, distanceM: 100, thresholdM: 500,
  })
  await remove(a, old.memberId).expect(200)
  await invite(b, 'owner').expect(200)
  expect((await visitModel.findDetailRow(visit)).user_role).toBe('foreman')
  const stats = await request.authed('get', '/admin/visit-stats?startDate=2026-11-10&endDate=2026-11-10', token).expect(200)
  for (const rows of [stats.body.data.byPerson, stats.body.data.list, stats.body.data.foremen]) {
    expect(rows).toMatchObject([{ userId: old.userId, role: 'foreman' }])
  }
})

it('账号角色缺失时，未移除的待确认关系仍能阻止改邀，软删除成员后不再阻止', async () => {
  const userId = await mini.createPlaceholderUser(phone)
  const memberId = await mini.addMember({ projectId: a, userId, role: 'foreman', status: 'pending' })
  await invite(b, 'owner').expect(409)
  expect(await accountRole()).toBeNull()
  await db.query('UPDATE project_member SET deleted_at = NOW() WHERE id = ?', [memberId])
  await invite(b, 'owner').expect(200)
  expect(await accountRole()).toBe('owner')
})

it('存在其他有效角色时，确认与账号字段一致的旧邀请也不能越过互斥校验', async () => {
  const wx = await mini.login('role-confirm-conflict')
  await mini.authed('post', '/auth/bind-phone', wx.token).send({ phone }).expect(200)
  await mini.verifyRealName(wx.token).expect(200)
  const pending = (await invite(a, 'owner')).body.data
  await mini.addMember({ projectId: b, userId: wx.userId, role: 'foreman' })
  const res = await mini.authed('post', `/invitations/${pending.memberId}/confirm`, wx.token).expect(409)
  expect(res.body.data.roleConflict).toBe(true)
  await mini.authed('get', `/projects/${a}`, wx.token).expect(404)
})

it('六个项目并发邀请不同的新手机号为监理，均能创建占位账号和待确认关系', async () => {
  const numbers = Array.from({ length: 6 }, (_, i) => `1380000333${i}`)
  const projects = await Promise.all(numbers.map(() => mini.createProject()))
  const results = await Promise.all(numbers.map((number, i) => invite(projects[i], 'supervisor', number)))
  expect(results.map((r) => r.status)).toEqual(numbers.map(() => 200))
  for (const result of results) {
    expect(result.body.data).toMatchObject({ isNewUser: true, role: 'supervisor', status: 'pending' })
  }
  const rows = await db.query(
    `SELECT u.phone, pm.project_id FROM user u JOIN project_member pm ON pm.user_id = u.id
      WHERE u.phone IN (?) AND u.role = 'supervisor' AND pm.role = 'supervisor' AND pm.status = 'pending'
      ORDER BY u.phone`,
    [numbers]
  )
  expect(rows).toEqual(numbers.map((number, i) => ({ phone: number, project_id: projects[i] })))
})

it('六个微信账号并发绑定不同的新手机号，均能绑定到各自账号', async () => {
  const numbers = Array.from({ length: 6 }, (_, i) => `1380000444${i}`)
  const accounts = await Promise.all(numbers.map((_, i) => mini.login(`role-bind-${i}`)))
  const results = await Promise.all(numbers.map((number, i) =>
    mini.authed('post', '/auth/bind-phone', accounts[i].token).send({ phone: number })
  ))
  expect(results.map((r) => r.status)).toEqual(numbers.map(() => 200))
  const rows = await db.query('SELECT id, phone FROM user WHERE phone IN (?) ORDER BY phone', [numbers])
  expect(rows).toEqual(numbers.map((number, i) => ({ id: accounts[i].userId, phone: number })))
})
