"""Local mirror counterpart of the platform departure brief; never infers exit."""
import datetime as dt
# 树莓派的出门提醒判断。用下一堂课、步行时间和缓冲时间计算何时提示。
ZONE=dt.timezone(dt.timedelta(hours=8))
# 综合离出发还剩多久、托盘与天气等因素生成简报，交给镜面和提醒逻辑展示。
def departure_brief(upcoming,settings,state,weather,now,dismissed=None):
    if not upcoming or settings.get('departureEnabled') is False or settings.get('privacy'):
        return None
    departure=upcoming['startAt']-(settings.get('walkMinutes',10)+settings.get('bufferMinutes',5))*60000
    key='departure:'+upcoming['instanceId']
    if now<departure-15*60000 or now>upcoming['startAt'] or key==dismissed:
        return None
    clock=dt.datetime.fromtimestamp(upcoming['startAt']/1000,ZONE).strftime('%H:%M')
    pieces=[clock+' '+upcoming['title']+(' · '+upcoming['location'] if upcoming.get('location') else ''),
            '建议%d分钟后出发'%max(1,(departure-now+59999)//60000) if departure>now else '建议现在准备出发']
    sensor=state.get('sensors',{}).get('card',{})
    # 课表决定提醒时机，卡片是否还在托盘上只用新鲜且有效的读数判断。
    fresh=sensor.get('quality')=='ok' and isinstance(sensor.get('at'),(int,float)) and -3000<=now-sensor['at']<7000
    if fresh and sensor.get('value')=='present':pieces.append('校园卡还在托盘')
    elif not fresh:pieces.append('托盘读数暂不可用，请自行确认校园卡')
    if weather and now-weather.get('at',0)<1800000 and weather.get('rainProbability',0)>=50:pieces.append('有降雨可能，记得带伞')
    return {'id':key,'courseId':upcoming['instanceId'],'departure':departure,'expires':upcoming['startAt'],
            'text':'；'.join(pieces)+'。','source':'course+time+fresh-sensors','cardSampledAt':sensor['at'] if fresh else None,'autoSpeak':False}
