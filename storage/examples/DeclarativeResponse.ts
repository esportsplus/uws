/* Responses that are put together once and then sent without calling into JavaScript */

import * as uWS from '../../src/index';
const port = 9001;

const app = uWS.App().get('/', new uWS.DeclarativeResponse()
  .writeHeader('content-type', 'text/plain')
  .end('Hello World!')
).get('/users/:id', new uWS.DeclarativeResponse()
  .writeHeader('content-type', 'text/plain')
  .write('User ')
  .writeParameterValue('id')
  .write(', page ')
  .writeQueryValue('page')
  .end()
).listen(port, (token) => {
  if (token) {
    console.log('Listening to port ' + port);
  } else {
    console.log('Failed to listen to port ' + port);
  }
});
