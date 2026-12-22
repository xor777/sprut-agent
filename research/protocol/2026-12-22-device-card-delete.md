# Карточка устройства, удалённого из контроллера, на хабе 3.0.0

Живое наблюдение 22.12.2026 на хабе владельца (`3.0.0`, ревизия `20131`). Две лампы ZigBee убраны из
контроллера кнопкой `Remove` их окон, их карточки остались на хабе. С согласия владельца обе карточки
удалены через `accessory.delete`.

| № | Наблюдение |
| --- | --- |
| D1 | После `Remove` карточка остаётся: `accessory.get` отдаёт `virtual: false`, `online: false`, `extensionKey: "Controller:zigbee_1"`, прежний `deviceId`, `hasScenarios: false`. Поля `deviceWindow` нет совсем. |
| D2 | У рабочего сервиса карточки `visible: false`, у `AccessoryInformation` `visible: true`. Кто скрыл сервис, хаб или человек, не известно. Штатная логика `LightbulbControl` на сервисе остаётся. |
| D3 | В `extensionChild.list` контроллера (62 устройства) этого `deviceId` нет. |
| D4 | `accessory.delete {id}` подтверждён ответом с `accessory.delete` за 80 и 50 мс (у виртуальных раньше 1,5–2,7 с). Сразу после этого `accessory.get` отвечает, что устройства нет, а в `accessory.list` исчезли ровно эти id. |
| D5 | События пришли в пределах 76 мс, часть до ответа: `accessory` `EVENT_REMOVE {id}`; `window` `EVENT_REMOVE` на каждую характеристику (`Characteristic/<aId>.<sId>.<cId>/`) и на строку в каждом мосту (`Bridge/<key>/Child/<aId>/`); `extensionChild` `EVENT_UPDATE` со `spaceKey: "notConnected"`, затем `EVENT_REMOVE {extensionKey, id}` в каждом мосту. |
| D6 | Чтение после удаления: `extensionChild.get` с `extensionKey` и `deviceId` ушедшей лампы и с выдуманным `id` хаб отклоняет как «не найден» (клиент возвращает `child: null` за 30–40 мс, вместе с подтверждением списком), существующего ребёнка отдаёт за 17 мс. `childCount` контроллера равен длине списка: 62 и 62, при `LOADED` и `enabled: true`. Дословный текст отказа не записан. |

Не проверено: удаление карточки, на которую ссылается сценарий; карточки других контроллеров (Xiaomi);
удаление устройства, которое ещё есть в контроллере.
