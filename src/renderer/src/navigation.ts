import { AudioLines, Library, ListMusic, Music2, PackageOpen } from 'lucide-react'

export const rooms = [
  { id: 'library', label: '曲库', description: '导入歌曲、管理分轨', icon: Library },
  { id: 'practice', label: '练习室', description: '分轨跟练、循环、录音', icon: Music2 },
  { id: 'rehearsal', label: '排练房', description: '编排曲目、连续播放和录音', icon: ListMusic },
  { id: 'arsenal', label: '军火库', description: '效果器、音色和监听', icon: PackageOpen },
  { id: 'realtime', label: '实时分轨', description: '边播放电脑音频边分离声部', icon: AudioLines }
] as const

export type Room = typeof rooms[number]['id']
